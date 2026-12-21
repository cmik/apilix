import { resolveVariables } from '../utils/variableResolver';
import { readAssertions, evaluateAssertions } from '@apilix/core/assertions';
import type { ExecutePayload, ExecuteResult } from '../api';

/**
 * Browser engine of the light mode (prototype). Sends a plain HTTP request with fetch.
 *
 * Supported: {{variables}}, path variables, headers, query, raw / urlencoded / form-data (text fields) / GraphQL
 * bodies, bearer / basic / API-key auth, redirects (followed by the browser), declarative assertions.
 *
 * Not supported yet (a clear warning comes back instead): scripts, cookies jar, OAuth, digest, file bodies,
 * databases, MongoDB, gRPC, WebSocket, proxies, TLS options, timings. The browser also hides some headers
 * (Cookie, Host, ...), follows redirects without telling, and refuses cross-origin calls the target does not allow.
 */

type Pair = { key?: string; value?: string; disabled?: boolean; type?: string };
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

export async function executeInBrowser(payload: ExecutePayload): Promise<ExecuteResult> {
  const started = Date.now();
  const item: any = payload.item;
  const req = item?.request || {};
  const environment = { ...(payload.environment || {}) };
  const collectionVariables = { ...(payload.collectionVariables || {}) };
  const globals = { ...(payload.globals || {}) };
  const collVars: Record<string, string> = {};
  for (const v of payload.collVars || []) if (v.key && !v.disabled) collVars[v.key] = v.value;
  const vars = { ...collVars, ...globals, ...collectionVariables, ...environment, ...(payload.dataRow || {}) };
  const warnings: string[] = [];
  const common = { updatedEnvironment: environment, updatedCollectionVariables: collectionVariables, updatedGlobals: globals, updatedCookies: payload.cookies, scriptLogs: [], warnings } as Partial<ExecuteResult>;

  const unsupported = (what: string) => ({
    status: 0, statusText: 'Not available in the web version', responseTime: 0, headers: {}, body: `${what} is not available in the web version of Apilix. Use the desktop app or the local server.`,
    size: 0, testResults: [], error: `${what} is not available in the web version`, ...common,
  } as unknown as ExecuteResult);
  const requestType = req.requestType;
  if (requestType && requestType !== 'http') return unsupported(`A ${requestType} request`);
  if (req.mongodb || req.database || req.grpc) return unsupported('This kind of request');

  const method = String(req.method || 'GET').toUpperCase();
  let url = resolveUrl(req.url, vars);
  const headers: Record<string, string> = {};
  for (const h of (req.header || []) as Pair[]) {
    if (!h.disabled && h.key) headers[resolveVariables(h.key, vars)] = resolveVariables(h.value || '', vars);
  }
  const hasHeader = (name: string) => Object.keys(headers).some(k => k.toLowerCase() === name.toLowerCase());

  const auth = req.auth;
  if (auth && auth.type && auth.type !== 'noauth') {
    if (auth.type === 'bearer') {
      const token = get(auth.bearer, 'token');
      if (token) headers['Authorization'] = `Bearer ${resolveVariables(token, vars)}`;
    } else if (auth.type === 'basic') {
      const raw = `${resolveVariables(get(auth.basic, 'username') || '', vars)}:${resolveVariables(get(auth.basic, 'password') || '', vars)}`;
      headers['Authorization'] = `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(raw)))}`;
    } else if (auth.type === 'apikey') {
      const name = resolveVariables(get(auth.apikey, 'key') || 'X-API-Key', vars);
      const value = resolveVariables(get(auth.apikey, 'value') || '', vars);
      if ((resolveVariables(get(auth.apikey, 'in') || 'header', vars) || 'header').trim() === 'query') {
        try { const u = new URL(url); u.searchParams.set(name, value); url = u.toString(); } catch { /* the request below reports the bad URL */ }
      } else headers[name] = value;
    } else warnings.push(`Auth type "${auth.type}" is not available in the web version: request sent without authentication.`);
  }

  let body: string | URLSearchParams | FormData | undefined;
  const b = req.body;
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
        headers['Content-Type'] = lang === 'json' ? 'application/json' : lang === 'xml' ? 'application/xml' : lang === 'html' ? 'text/html' : 'text/plain';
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
      headers['Content-Type'] = 'application/json';
    } else if (b.mode === 'file') warnings.push('File bodies are not available in the web version: request sent without a body.');
    else warnings.push(`Body type "${b.mode}" is not available in the web version: request sent without a body.`);
  }
  if (item.event?.some((e: any) => (e.script?.exec || []).join('').trim())) warnings.push('Scripts do not run in the web version yet.');

  const settings = { ...(req.requestSettings || {}), ...(payload.requestSettings || {}) };
  const timeout = typeof settings.timeout === 'number' && settings.timeout >= 0 ? settings.timeout : 30000;
  if (settings.followRedirects === false) warnings.push('"Follow redirects: off" is not available in the web version: redirects are followed.');
  try { new URL(url); } catch {
    const message = `Invalid URL: "${url}". Check the address and the variables it uses.`;
    return {
      protocol: 'http', status: 0, statusText: 'Request Failed', responseTime: Date.now() - started, resolvedUrl: url, requestHeaders: headers,
      headers: {}, body: message, size: 0, testResults: [], networkTimings: { dns: 0, tcp: 0, tls: 0, server: 0, total: 0 }, redirectChain: [], error: message, ...common,
    } as unknown as ExecuteResult;
  }
  const ctl = new AbortController();
  const timer = timeout > 0 ? setTimeout(() => ctl.abort(), timeout) : undefined; // 0 means no limit, as on the server
  try {
    const res = await fetch(url, { method, headers, body, signal: ctl.signal, redirect: 'follow' });
    const bytes = new Uint8Array(await res.arrayBuffer());
    const responseTime = Date.now() - started;
    const resHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => { resHeaders[k] = v; });
    const contentType = resHeaders['content-type'] || '';
    const isText = TEXT_TYPE.test(contentType.split(';', 1)[0].trim());
    const text = new TextDecoder().decode(bytes);
    let shown = text;
    if (isText) { try { const j = JSON.parse(text); shown = typeof j === 'string' ? j : JSON.stringify(j, null, 2); } catch { /* not JSON */ } }
    let bin = '';
    if (!isText) for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    let testResults: unknown[] = [];
    const assertions = readAssertions(item);
    if (assertions.length) {
      testResults = evaluateAssertions(assertions, { status: res.status, headers: resHeaders, responseTime, body: text }, { resolve: (t: string) => resolveVariables(t, vars) });
    }
    return {
      protocol: 'http', status: res.status, statusText: res.statusText, responseTime, resolvedUrl: res.url || url,
      requestHeaders: headers, requestBody: typeof body === 'string' ? body : body instanceof URLSearchParams ? body.toString() : body ? '[form data]' : undefined,
      headers: resHeaders, body: shown, bodyBase64: isText ? undefined : btoa(bin), size: bytes.length,
      testResults, networkTimings: { dns: 0, tcp: 0, tls: 0, server: responseTime, total: responseTime }, redirectChain: [], error: null, ...common,
    } as unknown as ExecuteResult;
  } catch (err) {
    const responseTime = Date.now() - started;
    const aborted = err instanceof DOMException && err.name === 'AbortError';
    // a browser reports a blocked cross-origin call as a bare network error: say what is likely
    const networkError = err instanceof TypeError && /failed to fetch|networkerror|load failed/i.test(err.message);
    const message = aborted
      ? `Timed out after ${timeout} ms`
      : networkError
        ? `${(err as Error).message}. In the browser this is often a cross-origin (CORS) refusal: the API must allow this site, or use the desktop app.`
        : (err as Error).message;
    return {
      protocol: 'http', status: 0, statusText: 'Request Failed', responseTime, resolvedUrl: url, requestHeaders: headers,
      headers: {}, body: message, size: 0, testResults: [], networkTimings: { dns: 0, tcp: 0, tls: 0, server: 0, total: responseTime }, redirectChain: [], error: message, ...common,
    } as unknown as ExecuteResult;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
