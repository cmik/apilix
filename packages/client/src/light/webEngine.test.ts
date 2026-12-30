import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeInBrowser } from './webEngine';
import type { ExecutePayload } from '../api';
import { runScriptInWorker, type ScriptOutcome } from './scriptRunner';

vi.mock('./scriptRunner', () => ({ runScriptInWorker: vi.fn() }));

function payload(request: Record<string, unknown>, extra: Partial<ExecutePayload> = {}): ExecutePayload {
  return { item: { id: 'r1', name: 'r', request } as never, environment: {}, collectionVariables: {}, globals: {}, ...extra };
}

function mockFetch(res: Response) {
  const fn = vi.fn().mockResolvedValue(res);
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('web engine (light mode)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('resolves variables, path variables and headers, and reads a JSON response', async () => {
    const fn = mockFetch(new Response('{"ok":true}', { status: 201, statusText: 'Created', headers: { 'content-type': 'application/json' } }));
    const r = await executeInBrowser(payload(
      { method: 'get', url: { raw: '{{base}}/users/:id?x=1', variable: [{ key: 'id', value: '{{uid}}' }] }, header: [{ key: 'X-T', value: '{{tok}}' }, { key: 'X-Off', value: 'no', disabled: true }] },
      { environment: { base: 'https://api.test', uid: '42 7', tok: 'abc' } },
    ));
    const [url, init] = fn.mock.calls[0];
    expect(url).toBe('https://api.test/users/42%207?x=1');
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ 'X-T': 'abc' });
    expect(r.status).toBe(201);
    expect(r.statusText).toBe('Created');
    expect(r.body).toBe('{\n  "ok": true\n}');
    expect(r.error).toBeNull();
  });

  it('a path variable named like a pattern is matched literally', async () => {
    const fn = mockFetch(new Response('x'));
    await executeInBrowser(payload({ method: 'GET', url: { raw: 'https://a.test/:a.b/:aXb', variable: [{ key: 'a.b', value: 'one' }] } }));
    expect(fn.mock.calls[0][0]).toBe('https://a.test/one/:aXb');
  });

  it('sends raw, urlencoded and GraphQL bodies with their content types, and no body on GET', async () => {
    const fn = mockFetch(new Response('ok'));
    await executeInBrowser(payload({ method: 'POST', url: 'https://a.test', body: { mode: 'raw', raw: '{"a":"{{v}}"}', options: { raw: { language: 'json' } } } }, { environment: { v: '1' } }));
    expect(fn.mock.calls[0][1].body).toBe('{"a":"1"}');
    expect(fn.mock.calls[0][1].headers['Content-Type']).toBe('application/json');
    await executeInBrowser(payload({ method: 'POST', url: 'https://a.test', body: { mode: 'urlencoded', urlencoded: [{ key: 'k', value: 'a b' }] } }));
    expect(String(fn.mock.calls[1][1].body)).toBe('k=a+b');
    await executeInBrowser(payload({ method: 'POST', url: 'https://a.test', body: { mode: 'graphql', graphql: { query: '{ me }', variables: '{"x":1}' } } }));
    expect(JSON.parse(fn.mock.calls[2][1].body)).toEqual({ query: '{ me }', variables: { x: 1 } });
    await executeInBrowser(payload({ method: 'GET', url: 'https://a.test', body: { mode: 'raw', raw: 'ignored' } }));
    expect(fn.mock.calls[3][1].body).toBeUndefined();
  });

  it('headers the browser sets itself are not shown as sent; User-Agent is left alone; a body on GET is reported', async () => {
    const fn = mockFetch(new Response('ok'));
    const r = await executeInBrowser(payload({ method: 'GET', url: 'https://a.test', header: [{ key: 'Cookie', value: 'a=b' }, { key: 'User-Agent', value: 'me' }, { key: 'X-Ok', value: '1' }], body: { mode: 'raw', raw: 'x' } }));
    expect(fn.mock.calls[0][1].headers).toEqual({ 'User-Agent': 'me', 'X-Ok': '1' });
    expect(r.requestHeaders).toEqual({ 'User-Agent': 'me', 'X-Ok': '1' });
    const warnings = (r as unknown as { warnings?: string[] }).warnings ?? [];
    expect(warnings.some(w => /"Cookie" header itself/.test(w))).toBe(true);
    expect(warnings.some(w => /GET request is sent without a body/.test(w))).toBe(true);
    expect(warnings.some(w => /User-Agent/.test(w))).toBe(false);
  });

  it('the signal of a run cancels the request in flight', async () => {
    vi.stubGlobal('fetch', vi.fn((_u: string, init: RequestInit) => new Promise((_res, rej) => {
      init.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    })));
    const ctl = new AbortController();
    const pending = executeInBrowser(payload({ method: 'GET', url: 'https://a.test' }), { signal: ctl.signal });
    ctl.abort();
    const r = await pending;
    expect(r.error).toBe('Cancelled');
  });

  it('applies bearer, basic and API-key auth, and warns for the others', async () => {
    const fn = mockFetch(new Response('ok'));
    await executeInBrowser(payload({ method: 'GET', url: 'https://a.test', auth: { type: 'bearer', bearer: [{ key: 'token', value: 'T' }] } }));
    expect(fn.mock.calls[0][1].headers.Authorization).toBe('Bearer T');
    await executeInBrowser(payload({ method: 'GET', url: 'https://a.test', auth: { type: 'basic', basic: [{ key: 'username', value: 'é' }, { key: 'password', value: 'p' }] } }));
    expect(fn.mock.calls[1][1].headers.Authorization).toBe(`Basic ${btoa(String.fromCharCode(...new TextEncoder().encode('é:p')))}`);
    await executeInBrowser(payload({ method: 'GET', url: 'https://a.test', auth: { type: 'apikey', apikey: [{ key: 'key', value: 'k' }, { key: 'value', value: 'v' }, { key: 'in', value: 'query' }] } }));
    expect(fn.mock.calls[2][0]).toBe('https://a.test/?k=v');
    const r = await executeInBrowser(payload({ method: 'GET', url: 'https://a.test', auth: { type: 'oauth2' } }));
    expect((r as { warnings?: string[] }).warnings?.join()).toContain('oauth2');
  });

  it('runs the declarative assertions', async () => {
    mockFetch(new Response('{"name":"Ada"}', { status: 200, headers: { 'content-type': 'application/json' } }));
    const item = { id: 'r1', name: 'r', request: { method: 'GET', url: 'https://a.test' }, apilix: { assertions: [{ type: 'status', op: 'equals', value: 200 }, { type: 'json', path: 'name', op: 'equals', value: 'Bob' }] } } as never;
    const r = await executeInBrowser({ item, environment: {}, collectionVariables: {}, globals: {} });
    expect(r.testResults.length).toBe(2);
    expect(r.testResults.map((t: { passed: boolean | null }) => t.passed)).toEqual([true, false]);
  });

  it('refuses a URL without a scheme instead of sending it to the page host', async () => {
    const fn = mockFetch(new Response('x'));
    const r = await executeInBrowser(payload({ method: 'GET', url: '{{base}}/users' }));
    expect(r.error).toMatch(/Invalid URL/);
    expect(fn).not.toHaveBeenCalled();
  });

  it('honours the saved timeout, 0 meaning no limit, and warns about redirects off', async () => {
    const fn = mockFetch(new Response('x'));
    const r = await executeInBrowser(payload({ method: 'GET', url: 'https://a.test', requestSettings: { timeout: 0, followRedirects: false } }));
    expect(r.status).toBe(200);
    expect((r as { warnings?: string[] }).warnings?.join()).toContain('Follow redirects');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('SOAP headers, a path variable as a query value, form bodies without a user Content-Type', async () => {
    const fn = mockFetch(new Response('x'));
    await executeInBrowser(payload({ method: 'POST', url: 'https://a.test', header: [{ key: 'content-type', value: 'text/plain' }], body: { mode: 'raw', raw: '<a/>', soap: { version: '1.1', action: 'Do' } } }));
    expect(fn.mock.calls[0][1].headers).toEqual({ 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '"Do"' });
    await executeInBrowser(payload({ method: 'GET', url: { raw: 'https://a.test/i?parent=:id&x=1', variable: [{ key: 'id', value: '7' }] } }));
    expect(fn.mock.calls[1][0]).toBe('https://a.test/i?parent=7&x=1');
    await executeInBrowser(payload({ method: 'POST', url: 'https://a.test', header: [{ key: 'Content-Type', value: 'multipart/form-data' }], body: { mode: 'formdata', formdata: [{ key: 'a', value: '1' }] } }));
    expect(fn.mock.calls[2][1].headers).toEqual({});
  });

  it('only a network error gets the CORS hint', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError("Failed to execute 'fetch': Invalid value")));
    expect((await executeInBrowser(payload({ method: 'GET', url: 'https://a.test' }))).error).not.toMatch(/CORS/);
  });

  it('says what is likely when the browser refuses the call, and on a timeout', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const r = await executeInBrowser(payload({ method: 'GET', url: 'https://a.test' }));
    expect(r.status).toBe(0);
    expect(r.error).toMatch(/CORS/);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('x', 'AbortError')));
    expect((await executeInBrowser(payload({ method: 'GET', url: 'https://a.test' }))).error).toMatch(/Timed out/);
  });

  it('answers clearly for what the web version cannot do, without sending anything', async () => {
    const fn = mockFetch(new Response('x'));
    for (const request of [{ requestType: 'mongodb', method: 'MONGO', url: '' }, { requestType: 'database', method: 'SQL', url: '', database: {} }, { method: 'GET', url: 'x', grpc: {} }]) {
      const r = await executeInBrowser(payload(request));
      expect(r.status).toBe(0);
      expect(r.error).toMatch(/web version/);
    }
    expect(fn).not.toHaveBeenCalled();
  });

  it('keeps a binary response as base64', async () => {
    mockFetch(new Response(new Uint8Array([0, 255, 1]), { headers: { 'content-type': 'application/octet-stream' } }));
    const r = await executeInBrowser(payload({ method: 'GET', url: 'https://a.test' }) as never);
    expect(r.bodyBase64).toBe(btoa(String.fromCharCode(0, 255, 1)));
  });
});

// The Worker itself is exercised in a real browser; here the engine is checked against what the runner returns.
const outcome = (extra: Partial<ScriptOutcome> = {}): ScriptOutcome => ({
  tests: [], updatedVariables: {}, updatedEnvMutations: {}, updatedCollVarMutations: {}, updatedGlobalMutations: {},
  consoleLogs: [], childRequests: [], headers: null, ...extra,
});
const withScripts = (request: Record<string, unknown>, events: Array<[string, string]>) => ({
  id: 'r1', name: 'r', request, event: events.map(([listen, code]) => ({ listen, script: { exec: [code] } })),
}) as never;

describe('web engine: scripts', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.mocked(runScriptInWorker).mockReset(); });

  it('forgets the variables a script removed, and uses the next scope that has them', async () => {
    vi.mocked(runScriptInWorker).mockResolvedValueOnce(outcome({ removed: { environment: ['host'], collectionVariables: [], globals: ['g'] } }));
    const r = await executeInBrowser({
      item: { name: 'a', event: [{ listen: 'prerequest', script: { type: '', exec: ['x'] } }], request: { method: 'GET', url: { raw: 'https://{{host}}/' } } } as never,
      environment: { host: 'env.test', keep: '1' }, collectionVariables: { host: 'coll.test' }, globals: { g: '1' }, collVars: [], cookies: {},
    } as never);
    expect(r.resolvedUrl).toBe('https://coll.test/');
    expect([r.updatedEnvironment, r.updatedGlobals]).toEqual([{ keep: '1' }, {}]);
  });

  it('tells each value scripts write, also one that is replaced before the request ends', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')));
    vi.mocked(runScriptInWorker).mockResolvedValueOnce(outcome({ updatedEnvMutations: { pass: 'tmp' } })).mockResolvedValueOnce(outcome({ updatedEnvMutations: { pass: 'last' } }));
    const onValue = vi.fn();
    const both = [{ listen: 'prerequest', script: { exec: ['a'] } }, { listen: 'test', script: { exec: ['b'] } }];
    await executeInBrowser({ ...payload({ method: 'GET', url: { raw: 'https://a.test' } }), item: { name: 'r', event: both, request: { method: 'GET', url: { raw: 'https://a.test' } } } } as unknown as ExecutePayload, { writtenSink: { environment: new Set(), collectionVariables: new Set(), globals: new Set(), onValue } });
    expect(onValue.mock.calls).toEqual([['pass', 'tmp'], ['pass', 'last']]);
  });

  it('a pre-request script sets a variable the request then uses, and adds a header', async () => {
    const fn = mockFetch(new Response('{}', { headers: { 'content-type': 'application/json' } }));
    vi.mocked(runScriptInWorker).mockResolvedValueOnce(outcome({ updatedEnvMutations: { base: 'https://api.test' }, updatedVariables: { base: 'https://api.test' }, headers: { 'X-Pre': 'yes' }, consoleLogs: [{ level: 'log', args: ['hi'] }] }));
    const item = withScripts({ method: 'GET', url: '{{base}}/x' }, [['prerequest', 'pm.environment.set("base","https://api.test")']]);
    const r = await executeInBrowser({ item, environment: {}, collectionVariables: {}, globals: {} });
    expect(fn.mock.calls[0][0]).toBe('https://api.test/x');
    expect(fn.mock.calls[0][1].headers).toEqual({ 'X-Pre': 'yes' });
    expect(r.updatedEnvironment).toEqual({ base: 'https://api.test' });
    expect(r.scriptLogs).toEqual([{ level: 'log', args: ['hi'] }]);
  });

  it('skipRequest sends nothing; the error of a pre-request script is shown', async () => {
    const fn = mockFetch(new Response('x'));
    vi.mocked(runScriptInWorker).mockResolvedValueOnce(outcome({ skipRequest: true, tests: [{ name: '__ScriptError__', passed: false, error: 'boom' }, { name: 'other', passed: true }] }));
    const item = withScripts({ method: 'GET', url: 'https://a.test' }, [['prerequest', 'x']]);
    const r = await executeInBrowser({ item, environment: {}, collectionVariables: {}, globals: {} });
    expect(fn).not.toHaveBeenCalled();
    expect(r.statusText).toBe('Skipped');
    expect(r.testResults).toEqual([{ name: '__ScriptError__', passed: false, error: 'boom' }]);
  });

  it('an invalid URL still shows the error of the pre-request script', async () => {
    const fn = mockFetch(new Response('x'));
    vi.mocked(runScriptInWorker).mockResolvedValueOnce(outcome({ tests: [{ name: '__ScriptError__', passed: false, error: 'boom' }, { name: 'other', passed: true }] }));
    const item = withScripts({ method: 'GET', url: '{{base}}/users' }, [['prerequest', 'x']]);
    const r = await executeInBrowser({ item, environment: {}, collectionVariables: {}, globals: {} });
    expect(r.error).toMatch(/Invalid URL/);
    expect(fn).not.toHaveBeenCalled();
    expect(r.testResults).toEqual([{ name: '__ScriptError__', passed: false, error: 'boom' }]);
  });

  it('a test script gets the response, its tests come back with the assertions, its variables land in the right scope', async () => {
    mockFetch(new Response('{"name":"Ada"}', { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' } }));
    vi.mocked(runScriptInWorker).mockResolvedValueOnce(outcome({
      tests: [{ name: 'ok', passed: true }], updatedVariables: { seen: '1', fromEnv: '2' }, updatedGlobalMutations: { g: '3' }, nextRequest: 'Next',
    }));
    const item = withScripts({ method: 'GET', url: 'https://a.test' }, [['test', 'pm.test()']]);
    (item as { apilix?: unknown }).apilix = { assertions: [{ type: 'status', op: 'equals', value: 200 }] };
    const r = await executeInBrowser({ item, environment: { fromEnv: '0' }, collectionVariables: {}, globals: {} });
    const [code, response, , deps] = vi.mocked(runScriptInWorker).mock.calls[0];
    expect(code).toBe('pm.test()');
    expect(response).toMatchObject({ code: 200, status: 'OK', jsonData: { name: 'Ada' } });
    expect((deps as { context: { url: string; method: string } }).context).toMatchObject({ url: 'https://a.test', method: 'GET' });
    expect(r.testResults.map((t: { name: string }) => t.name)).toEqual(['ok', expect.any(String)]);
    expect(r.updatedEnvironment).toEqual({ fromEnv: '2' }); // an existing environment key stays in the environment
    expect(r.updatedCollectionVariables).toEqual({ seen: '1' });
    expect(r.updatedGlobals).toEqual({ g: '3' });
    expect((r as { nextRequest?: unknown }).nextRequest).toBe('Next');
  });

  it('the collection goes to the Worker only for a script that launches requests, and a child runs through the engine', async () => {
    const fn = vi.fn().mockImplementation(async () => new Response('{}')); // a Response body can be read once
    vi.stubGlobal('fetch', fn);
    vi.mocked(runScriptInWorker).mockResolvedValue(outcome());
    const plain = withScripts({ method: 'GET', url: 'https://a.test' }, [['test', 'pm.test()']]);
    await executeInBrowser({ item: plain, environment: {}, collectionVariables: {}, globals: {}, collectionItems: [{ id: 'z' } as never] });
    expect((vi.mocked(runScriptInWorker).mock.calls[0][3] as { collectionItems?: unknown }).collectionItems).toBeUndefined();
    const launcher = withScripts({ method: 'GET', url: 'https://a.test' }, [['test', 'pm.executeRequest("z")']]);
    await executeInBrowser({ item: launcher, environment: {}, collectionVariables: {}, globals: {}, collectionItems: [{ id: 'z' } as never] });
    const call = vi.mocked(runScriptInWorker).mock.calls[1];
    expect((call[3] as { collectionItems?: unknown[] }).collectionItems).toHaveLength(1);
    const child = call[4] as (item: unknown, ctx: unknown) => Promise<{ status: number }>;
    const res = await child({ id: 'z', name: 'z', request: { method: 'GET', url: 'https://child.test' } }, { environment: {}, collectionVariables: {}, globals: {}, childDepth: 1 });
    expect(res.status).toBe(200);
    expect(fn.mock.calls.at(-1)?.[0]).toBe('https://child.test');
  });

  it('a script that cannot run says so as a failed test, the request is still sent', async () => {
    mockFetch(new Response('x'));
    vi.mocked(runScriptInWorker).mockResolvedValueOnce(outcome({ tests: [{ name: '__ScriptError__', passed: false, error: 'Script execution timed out after 30000 ms' }] }));
    const item = withScripts({ method: 'GET', url: 'https://a.test' }, [['prerequest', 'while(true){}']]);
    const r = await executeInBrowser({ item, environment: {}, collectionVariables: {}, globals: {} });
    expect(r.status).toBe(200);
    expect(r.testResults[0]).toMatchObject({ name: '__ScriptError__', passed: false });
  });
});

describe('header names', () => {
  it('the engine own header replaces one the user typed with another case, it is never joined', async () => {
    const fn = vi.fn().mockImplementation(async () => new Response('{}'));
    vi.stubGlobal('fetch', fn);
    await executeInBrowser({ item: { id: 'a', name: 'a', request: { method: 'GET', url: 'https://a.test', header: [{ key: 'authorization', value: 'Bearer old' }], auth: { type: 'bearer', bearer: [{ key: 'token', value: 'new' }] } } }, environment: {}, collectionVariables: {}, globals: {} } as never);
    const sent = fn.mock.calls[0][1].headers as Record<string, string>;
    expect(Object.keys(sent).filter(k => k.toLowerCase() === 'authorization')).toEqual(['Authorization']);
    expect(sent.Authorization).toBe('Bearer new');
  });
});
