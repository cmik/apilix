import { resolveVariables } from '../utils/variableResolver';
import { checkDomain } from '@apilix/core/domain-allowlist';
import { readAssertions, evaluateAssertions } from '@apilix/core/assertions';
import type { ExecutePayload, ExecuteResult } from '../api';
import { runScriptInWorker, type ScriptOutcome } from './scriptRunner';
import { webSettings } from './webSettings';
import { WIRE_TEXT } from './wireText';

/**
 * Browser engine of the light mode (prototype). Sends a plain HTTP request with fetch.
 *
 * Supported: {{variables}}, path variables, headers, query, raw / urlencoded / form-data (text fields) / GraphQL
 * bodies, bearer / basic / API-key auth, redirects (followed by the browser), declarative assertions, pre-request
 * and test scripts (the real `apx` / `pm` API, in a Web Worker: see scriptRunner.ts).
 *
 * Not supported yet (a clear warning comes back instead): cookies jar, OAuth, digest, file bodies,
 * databases, MongoDB, gRPC, WebSocket, proxies, TLS options, timings. The browser also hides some headers
 * (Cookie, Host, ...), follows redirects without telling, and refuses cross-origin calls the target does not allow.
 */

type Pair = { key?: string; value?: string; disabled?: boolean; type?: string };
const DB_METHODS = new Set(['MONGO', 'GRPC', 'WS', 'MYSQL', 'POSTGRESQL', 'SQLITE', 'CASSANDRA', 'ORACLE', 'MSSQL', 'REDIS', 'DYNAMODB']);
const TEXT_TYPE = /^(text\/|application\/(?:[^/]+\+)?(?:json|xml)$|application\/(?:javascript|x-javascript|graphql|x-www-form-urlencoded|yaml|x-yaml)$)/i;

function resolveUrl(urlObj: any, vars: Record<string, string>): string {
  if (typeof urlObj === 'string') return resolveVariables(urlObj, vars);
  let url: string;
  if (urlObj?.raw) {
    url = resolveVariables(urlObj.raw, vars);
  } else {
    const protocol = String(urlObj?.protocol || 'https').replace('://', '');
    const host = (Array.isArray(urlObj?.host) ? urlObj.host.join('.') : urlObj?.host) || '';
    const path = (Array.isArray(urlObj?.path) ? urlObj.path.join('/') : urlObj?.path) || '';
    const query = ((urlObj?.query || []) as Pair[]).filter(q => !q.disabled)
      .map(q => `${encodeURIComponent(resolveVariables(q.key || '', vars))}=${encodeURIComponent(resolveVariables(q.value || '', vars))}`).join('&');
    url = resolveVariables(`${protocol}://${host}/${String(path).replace(/^\//, '')}${query ? `?${query}` : ''}`, vars);
  }
  for (const v of (urlObj?.variable || []) as Pair[]) {
    if (!v || v.disabled) continue;
    const key = resolveVariables(v.key || '', vars);
    if (!key) continue;
    const value = encodeURIComponent(resolveVariables(v.value || '', vars));
    // like the server: the key is escaped, and must end the path segment or the value
    url = url.replace(new RegExp(`:${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/|$|\\?|#|&)`, 'g'), value);
  }
  return url;
}

const get = (list: Pair[] | undefined, key: string) => (list || []).find(b => b.key === key)?.value;

const without = (scope: Record<string, string>, names: string[]): Record<string, string> => {
  const drop = new Set(names);
  return Object.fromEntries(Object.entries(scope).filter(([k]) => !drop.has(k)));
};

const scriptCode = (item: any, listen: string): string => {
  const e = (item?.event || []).find((ev: any) => ev.listen === listen);
  const exec = e?.script?.exec;
  return (Array.isArray(exec) ? exec.join('\n') : exec || '').trim();
};

/** The names scripts write, by scope, and each value written. */
export type WrittenSink = Record<'environment' | 'collectionVariables' | 'globals', Set<string>> & { onValue?: (name: string, value: unknown) => void };

export async function executeInBrowser(payload: ExecutePayload, internal: { childDepth?: number; conditionalExecution?: boolean; iteration?: number; schemaCheck?: ((item: unknown, result: unknown) => { name: string; skipped?: boolean } | null) | null; signal?: AbortSignal; writtenSink?: WrittenSink; /** Sent by a block that waits: the time it has left. */ maxTimeout?: number } = {}): Promise<ExecuteResult> {
  const started = Date.now();
  const item: any = payload.item;
  const req = item?.request || {};
  let environment = { ...(payload.environment || {}) };
  let collectionVariables = { ...(payload.collectionVariables || {}) };
  let globals = { ...(payload.globals || {}) };
  const collVars: Record<string, string> = {};
  for (const v of payload.collVars || []) if (v.key && !v.disabled) collVars[v.key] = v.value;
  let vars = { ...collVars, ...globals, ...collectionVariables, ...environment, ...(payload.dataRow || {}) };
  const originalEnvKeys = new Set(Object.keys(environment));
  const warnings: string[] = [];
  let scriptLogs: ScriptOutcome['consoleLogs'] = [];
  let preChildRequests: unknown[] = [];
  // the scopes as they stand now (scripts change them): read when a result is built
  // domains refused to the request, its scripts or the requests they launch
  const blocked = new Set<string>();
  const note = (hosts: string[] | undefined) => { for (const h of hosts ?? []) blocked.add(h); };
  const common = () => ({ ...(blocked.size ? { blockedHosts: [...blocked] } : {}), updatedEnvironment: environment, updatedCollectionVariables: collectionVariables, updatedGlobals: globals, updatedCookies: payload.cookies, scriptLogs, preChildRequests, warnings }) as Partial<ExecuteResult>;

  // Same routing as the server engine: a script's changes go to the scope they belong to
  const applyMutations = (o: ScriptOutcome) => {
    const tracked = new Set([...Object.keys(o.updatedEnvMutations), ...Object.keys(o.updatedCollVarMutations), ...Object.keys(o.updatedGlobalMutations)]);
    const removed = o.removed ?? { environment: [], collectionVariables: [], globals: [] };
    const env = { ...without(environment, removed.environment), ...o.updatedEnvMutations };
    const coll = { ...without(collectionVariables, removed.collectionVariables), ...o.updatedCollVarMutations };
    for (const [k, v] of Object.entries(o.updatedVariables)) {
      if (tracked.has(k)) continue;
      if (originalEnvKeys.has(k)) env[k] = v; else coll[k] = v;
      internal.writtenSink?.[originalEnvKeys.has(k) ? 'environment' : 'collectionVariables'].add(k);
    }
    const written = { environment: o.updatedEnvMutations, collectionVariables: o.updatedCollVarMutations, globals: o.updatedGlobalMutations };
    for (const scope of ['environment', 'collectionVariables', 'globals'] as const) for (const k of [...Object.keys(written[scope]), ...removed[scope]]) internal.writtenSink?.[scope].add(k);
    for (const set of [...Object.values(written), o.updatedVariables]) for (const [k, v] of Object.entries(set)) internal.writtenSink?.onValue?.(k, v);
    environment = env;
    collectionVariables = coll;
    globals = { ...without(globals, removed.globals), ...o.updatedGlobalMutations };
    // a removed variable falls back to the next scope that has it, or to nothing
    const gone = Object.values(removed).flat();
    const settled: Record<string, string> = { ...collVars, ...globals, ...collectionVariables, ...environment, ...(payload.dataRow || {}) };
    vars = { ...without(vars, gone), ...Object.fromEntries(gone.filter(k => Object.hasOwn(settled, k)).map(k => [k, settled[k]])), ...o.updatedVariables, ...o.updatedGlobalMutations };
  };
  const childDepth = internal.childDepth || 0;
  const scriptDeps = (code: string, extra: Record<string, unknown> = {}) => ({
    // the collection travels to the Worker only for a script that launches requests
    ...(code.includes('executeRequest') ? { collectionItems: payload.collectionItems || [] } : {}),
    schemaRegistry: payload.schemas || [],
    childDepth,
    secretKeys: payload.secretKeys || [],
    allowedDomains: payload.allowedDomains,
    maxChildDepth: webSettings.childRequestMaxDepth,
    context: { environment, collectionVariables, globals, dataRow: payload.dataRow || {}, collVars: payload.collVars || [], cookies: payload.cookies || {}, mockBase: null, mongoConnections: {}, databases: [], ...extra },
    requestId: item?.id || '',
    iteration: internal.iteration || 1,
  });
  // apx.executeRequest: the child request goes through this same engine, scripts included
  const child = async (childItem: unknown, ctx: any) => {
    const result = await executeInBrowser({
      item: childItem as never, environment: ctx.environment, collectionVariables: ctx.collectionVariables, globals: ctx.globals,
      dataRow: ctx.dataRow, collVars: ctx.collVars, cookies: ctx.cookies, collectionItems: ctx.collectionItems, schemas: payload.schemas,
      secretKeys: ctx.secretKeys,
      allowedDomains: ctx.allowedDomains,
    }, { childDepth: ctx.childDepth, schemaCheck: internal.schemaCheck, writtenSink: internal.writtenSink, signal: internal.signal });
    // the schema linked to the child request is checked here: a function cannot go to the Worker. The mismatch is a
    // test of the child's result; it does not fail the calling request as it does on the server.
    if (internal.schemaCheck) {
      let t: { name: string } | null = null;
      try { t = internal.schemaCheck(childItem, result); } catch { t = null; }
      if (t) result.testResults = [...(result.testResults || []), t] as never;
    }
    note(result.blockedHosts);
    return result;
  };

  const unsupported = (what: string) => ({
    status: 0, statusText: 'Not available in the web version', responseTime: 0, headers: {}, body: `${what} is not available in the web version of Apilix. Use the desktop app or the local server.`,
    size: 0, testResults: [], error: `${what} is not available in the web version`, ...common(),
  } as unknown as ExecuteResult);
  const requestType = req.requestType;
  if (requestType && requestType !== 'http') return unsupported(`A ${requestType} request`);
  // the same kinds as the server's: the typed ones, the legacy `sql` block and the database methods
  if (req.mongodb || req.database || req.grpc || req.sql || DB_METHODS.has(String(req.method || '').toUpperCase())) return unsupported('This kind of request');

  // Pre-request script: it can change the variables, add headers or skip the request
  let scriptHeaders: Record<string, string> | null = null;
  let preTests: Array<Record<string, unknown>> = [];
  const preCode = scriptCode(item, 'prerequest');
  if (preCode) {
    const o = await runScriptInWorker(preCode, null, vars, scriptDeps(preCode), child, undefined, internal.signal);
    applyMutations(o);
    note(o.blockedHosts);
    scriptLogs = [...scriptLogs, ...o.consoleLogs];
    preChildRequests = o.childRequests;
    scriptHeaders = o.headers;
    // the errors of a pre-request script are shown too (the request is still sent, as on the server)
    preTests = o.tests.filter(t => t && (t.synthetic === true || t.depthLimit === true || t.name === '__ScriptError__'));
    if (o.skipRequest === true && internal.conditionalExecution !== false) {
      return { status: 0, statusText: 'Skipped', responseTime: 0, resolvedUrl: '', requestHeaders: {}, headers: {}, body: '', size: 0, testResults: preTests, skipped: true, error: null, ...common() } as unknown as ExecuteResult;
    }
  }

  const method = String(req.method || 'GET').toUpperCase();
  let url = resolveUrl(req.url, vars);
  const headers: Record<string, string> = {};
  for (const h of (req.header || []) as Pair[]) {
    if (!h.disabled && h.key) headers[resolveVariables(h.key, vars)] = resolveVariables(h.value || '', vars);
  }
  // one value per header whatever the case of the name: the engine's own value replaces a user's, never joins it
  const setHeader = (name: string, value: string) => { for (const k of Object.keys(headers)) if (k.toLowerCase() === name.toLowerCase()) delete headers[k]; headers[name] = value; };
  const hasHeader = (name: string) => Object.keys(headers).some(k => k.toLowerCase() === name.toLowerCase());

  if (Object.values(payload.cookies || {}).some(list => Array.isArray(list) && list.length > 0)) warnings.push('The cookie jar is not available in the web version: cookies are neither sent nor stored.');
  for (const forbidden of Object.keys(headers)) {
    if (/^(cookie|host|origin|referer|connection|content-length)$/i.test(forbidden)) { warnings.push(`The browser sets the "${forbidden}" header itself: yours is ignored.`); delete headers[forbidden]; } // not shown as sent: it is not
  }

  const auth = req.auth;
  if (auth && auth.type && auth.type !== 'noauth') {
    if (auth.type === 'bearer') {
      const token = get(auth.bearer, 'token');
      if (token) setHeader('Authorization', `Bearer ${resolveVariables(token, vars)}`);
    } else if (auth.type === 'basic') {
      const raw = `${resolveVariables(get(auth.basic, 'username') || '', vars)}:${resolveVariables(get(auth.basic, 'password') || '', vars)}`;
      setHeader('Authorization', `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(raw)))}`);
    } else if (auth.type === 'apikey') {
      const name = resolveVariables(get(auth.apikey, 'key') || 'X-API-Key', vars);
      const value = resolveVariables(get(auth.apikey, 'value') || '', vars);
      if ((resolveVariables(get(auth.apikey, 'in') || 'header', vars) || 'header').trim() === 'query') {
        try { const u = new URL(url); u.searchParams.set(name, value); url = u.toString(); } catch { /* the request below reports the bad URL */ }
      } else setHeader(name, value);
    } else warnings.push(`Auth type "${auth.type}" is not available in the web version: request sent without authentication.`);
  }

  for (const [name, value] of Object.entries(scriptHeaders || {})) {
    if (!name || value === undefined || value === null) continue;
    for (const existing of Object.keys(headers)) if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
    headers[name] = String(value);
  }

  let body: string | URLSearchParams | FormData | undefined;
  const b = req.body;
  if (b && b.mode && b.mode !== 'none' && (method === 'GET' || method === 'HEAD')) warnings.push(`A ${method} request is sent without a body in the web version.`);
  if (b && b.mode && b.mode !== 'none' && method !== 'GET' && method !== 'HEAD') {
    if (b.mode === 'raw') {
      body = resolveVariables(b.raw || '', vars);
      if (b.soap) {
        // like the server: protocol headers whatever the user typed
        for (const k of Object.keys(headers)) if (/^(content-type|soapaction)$/i.test(k)) delete headers[k];
        if (b.soap.version === '1.2') headers['Content-Type'] = `application/soap+xml; charset=utf-8${b.soap.action ? `; action="${b.soap.action}"` : ''}`;
        else { headers['Content-Type'] = 'text/xml; charset=utf-8'; if (b.soap.action) headers['SOAPAction'] = `"${b.soap.action}"`; }
      } else if (!hasHeader('content-type')) {
        const lang = b.options?.raw?.language;
        setHeader('Content-Type', lang === 'json' ? 'application/json' : lang === 'xml' ? 'application/xml' : lang === 'html' ? 'text/html' : 'text/plain');
      }
    } else if (b.mode === 'urlencoded') {
      const p = new URLSearchParams();
      for (const e of (b.urlencoded || []) as Pair[]) if (!e.disabled) p.append(resolveVariables(e.key || '', vars), resolveVariables(e.value || '', vars));
      body = p;
      for (const k of Object.keys(headers)) if (k.toLowerCase() === 'content-type') delete headers[k];
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (b.mode === 'formdata') {
      const f = new FormData(); // the browser sets the boundary itself
      for (const e of (b.formdata || []) as Pair[]) {
        if (e.disabled) continue;
        const key = resolveVariables(e.key || '', vars);
        if (e.type === 'file') warnings.push(`File field "${key}" skipped: files are not available in the web version.`);
        else f.append(key, resolveVariables(e.value || '', vars));
      }
      body = f;
      for (const k of Object.keys(headers)) if (k.toLowerCase() === 'content-type') delete headers[k]; // the browser adds the boundary itself
    } else if (b.mode === 'graphql') {
      const payloadGql: Record<string, unknown> = { query: b.graphql?.query || '' };
      if (b.graphql?.variables) { try { payloadGql.variables = JSON.parse(b.graphql.variables); } catch { /* sent without variables */ } }
      body = JSON.stringify(payloadGql);
      setHeader('Content-Type', 'application/json');
    } else if (b.mode === 'file') warnings.push('File bodies are not available in the web version: request sent without a body.');
    else warnings.push(`Body type "${b.mode}" is not available in the web version: request sent without a body.`);
  }

  const settings = { ...(req.requestSettings || {}), ...(payload.requestSettings || {}) };
  const own = typeof settings.timeout === 'number' && settings.timeout >= 0 ? settings.timeout : webSettings.requestTimeout;
  const timeout = internal.maxTimeout ? Math.min(own > 0 ? own : Infinity, internal.maxTimeout) : own;
  if (typeof settings.sslVerification === 'boolean' || settings.proxyEnabled === true) warnings.push('Proxy and certificate settings are not available in the web version: the browser decides.');
  if (settings.followRedirects === false) warnings.push('"Follow redirects: off" is not available in the web version: redirects are followed.');
  try { new URL(url); } catch {
    const message = `Invalid URL: "${url}". Check the address and the variables it uses.`;
    return {
      protocol: 'http', status: 0, statusText: 'Request Failed', responseTime: Date.now() - started, resolvedUrl: url, requestHeaders: headers,
      headers: {}, body: message, size: 0, testResults: preTests, networkTimings: { dns: 0, tcp: 0, tls: 0, server: 0, total: 0 }, redirectChain: [], error: message, ...common(),
    } as unknown as ExecuteResult;
  }
  // the URL that is called; a redirect is followed by the browser and cannot be checked here
  try {
    checkDomain(url, payload.allowedDomains, blocked);
  } catch (err) {
    const message = (err as Error).message;
    return {
      domainBlocked: true, protocol: 'http', status: 0, statusText: 'Request Failed', responseTime: 0, resolvedUrl: url, requestHeaders: headers,
      headers: {}, body: message, size: 0, testResults: preTests, networkTimings: { dns: 0, tcp: 0, tls: 0, server: 0, total: 0 }, redirectChain: [], error: message, ...common(),
    } as unknown as ExecuteResult;
  }
  const ctl = new AbortController();
  // the Runner's Stop cancels the request in flight (a call without time limit would block it for ever)
  if (internal.signal?.aborted) ctl.abort(); else internal.signal?.addEventListener('abort', () => ctl.abort(), { once: true });
  // the time of a block counts from the start, its script included: a request that is late is not sent
  const left = internal.maxTimeout ? Math.min(timeout, internal.maxTimeout - (Date.now() - started)) : timeout;
  if (internal.maxTimeout && left <= 0) ctl.abort();
  const timer = left > 0 ? setTimeout(() => ctl.abort(), left) : undefined; // 0 means no limit, as on the server
  const sentAt = Date.now(); // the time of the call alone: not the scripts, not the child requests
  let res: Response;
  let bytes: Uint8Array;
  try {
    res = await fetch(url, { method, headers, body, signal: ctl.signal, redirect: 'follow' });
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    const responseTime = Date.now() - sentAt;
    const aborted = err instanceof DOMException && err.name === 'AbortError';
    // a browser reports a blocked cross-origin call as a bare network error: say what is likely
    const networkError = err instanceof TypeError && /failed to fetch|networkerror|load failed/i.test(err.message);
    const message = aborted
      ? (internal.signal?.aborted ? 'Cancelled' : `Timed out after ${timeout} ms`)
      : networkError
        ? `${(err as Error).message}. In the browser this is often a cross-origin (CORS) refusal: the API must allow this site, or use the desktop app.`
        : (err as Error).message;
    return {
      protocol: 'http', status: 0, statusText: 'Request Failed', responseTime, resolvedUrl: url, requestHeaders: headers,
      headers: {}, body: message, size: 0, testResults: preTests, networkTimings: { dns: 0, tcp: 0, tls: 0, server: 0, total: responseTime }, redirectChain: [], error: message, ...common(),
    } as unknown as ExecuteResult;
  } finally {
    if (timer) clearTimeout(timer);
  }
  const responseTime = Date.now() - sentAt;
  const resHeaders: Record<string, string> = {};
  res.headers.forEach((v, k) => { resHeaders[k] = v; });
  const contentType = resHeaders['content-type'] || '';
  const isText = TEXT_TYPE.test(contentType.split(';', 1)[0].trim());
  // a text file offered for download keeps its exact bytes, as on the server
  const isDownload = /attachment|filename\*?\s*=/i.test(resHeaders['content-disposition'] || '');
  const text = new TextDecoder().decode(bytes);
  let shown = text;
  if (isText) { try { const j = JSON.parse(text); shown = typeof j === 'string' ? j : JSON.stringify(j, null, 2); } catch { /* not JSON */ } }
  let bin = '';
  if (!isText || isDownload) for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  let testResults: unknown[] = [...preTests];
  let testChildRequests: unknown[] = [];
  let nextRequest: unknown;
  let nextRequestById: unknown;
  const requestBodyText = typeof body === 'string' ? body : body instanceof URLSearchParams ? body.toString() : body ? '[form data]' : undefined;
  const testCode = scriptCode(item, 'test');
  if (testCode) {
    let jsonData: unknown = shown;
    if (isText) { try { jsonData = JSON.parse(text); } catch { /* stays text */ } }
    const o = await runScriptInWorker(testCode,
      { code: res.status, status: res.statusText, responseTime, headers: resHeaders, body: shown, jsonData },
      vars, scriptDeps(testCode, { url, method, requestHeaders: { ...headers }, requestBody: requestBodyText }), child, undefined, internal.signal);
    applyMutations(o);
    note(o.blockedHosts);
    scriptLogs = [...scriptLogs, ...o.consoleLogs];
    testResults = [...testResults, ...o.tests];
    testChildRequests = o.childRequests;
    nextRequest = o.nextRequest;
    nextRequestById = o.nextRequestById;
  }
  const assertions = readAssertions(item);
  if (assertions.length) {
    testResults = [...testResults, ...evaluateAssertions(assertions, { status: res.status, headers: resHeaders, responseTime, body: text }, { resolve: (t: string) => resolveVariables(t, vars) })];
  }
  const done = {
    protocol: 'http', status: res.status, statusText: res.statusText, responseTime, resolvedUrl: res.url || url,
    requestHeaders: headers, requestBody: requestBodyText,
    headers: resHeaders, body: shown, bodyBase64: isText && !isDownload ? undefined : btoa(bin), size: bytes.length,
    testResults, networkTimings: { dns: 0, tcp: 0, tls: 0, server: responseTime, total: responseTime }, redirectChain: [], testChildRequests, nextRequest, nextRequestById, error: null, ...common(),
  } as unknown as ExecuteResult;
  // not enumerable: it must not double what is copied or saved
  return Object.defineProperty(done, WIRE_TEXT, { value: text, enumerable: false });
}
