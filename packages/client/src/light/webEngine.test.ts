import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeInBrowser } from './webEngine';
import type { ExecutePayload } from '../api';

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

  it('warns that scripts do not run, and keeps a binary response as base64', async () => {
    mockFetch(new Response(new Uint8Array([0, 255, 1]), { headers: { 'content-type': 'application/octet-stream' } }));
    const r = await executeInBrowser(payload({ method: 'GET', url: 'https://a.test' }) as never);
    expect(r.bodyBase64).toBe(btoa(String.fromCharCode(0, 255, 1)));
    mockFetch(new Response('x'));
    const item = { id: 'r', name: 'r', request: { method: 'GET', url: 'https://a.test' }, event: [{ listen: 'test', script: { exec: ['pm.test(1)'] } }] } as never;
    const r2 = await executeInBrowser({ item, environment: {}, collectionVariables: {}, globals: {} });
    expect((r2 as { warnings?: string[] }).warnings?.join()).toContain('Scripts');
  });
});
