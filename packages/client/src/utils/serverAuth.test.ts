// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { apiFetch, authHeaders, serverToken, ACCESS_TOKEN_HEADER } from './serverAuth';

const setToken = (t?: string) => { (window as any).electronAPI = t === undefined ? undefined : { serverToken: t }; };

afterEach(() => { setToken(undefined); vi.unstubAllGlobals(); });

describe('access token for the local server', () => {
  it('is absent outside the desktop app, or when empty', () => {
    expect(serverToken()).toBeUndefined();
    setToken('');
    expect(serverToken()).toBeUndefined();
    expect(authHeaders()).toEqual({});
  });

  it('passes a call through untouched when there is no token', async () => {
    const f = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', f);
    const init = { method: 'POST', headers: { a: 'b' } };
    await apiFetch('/api/x', init);
    expect(f).toHaveBeenCalledWith('/api/x', init);
  });

  it('adds the header to plain, Headers and array headers, keeping the others', async () => {
    setToken('tok');
    const f = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', f);
    await apiFetch('/api/x', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    await apiFetch('/api/x', { headers: new Headers({ A: '1' }) });
    await apiFetch('/api/x', { headers: [['B', '2']] });
    await apiFetch('/api/x');
    const sent = f.mock.calls.map((c) => c[1].headers);
    expect(sent[0]).toEqual({ 'Content-Type': 'application/json', [ACCESS_TOKEN_HEADER]: 'tok' });
    expect(sent[1]).toEqual({ a: '1', [ACCESS_TOKEN_HEADER]: 'tok' });
    expect(sent[2]).toEqual({ B: '2', [ACCESS_TOKEN_HEADER]: 'tok' });
    expect(sent[3]).toEqual({ [ACCESS_TOKEN_HEADER]: 'tok' });
    expect(f.mock.calls[0][1].method).toBe('POST');
  });
});

describe('event stream from the local server', () => {
  const sse = (chunks: string[]) => new Response(new ReadableStream({
    start(c) { const enc = new TextEncoder(); for (const x of chunks) c.enqueue(enc.encode(x)); c.close(); },
  }), { headers: { 'Content-Type': 'text/event-stream' } });

  it('uses the browser EventSource when there is no token', async () => {
    const ctor = vi.fn();
    vi.stubGlobal('EventSource', ctor);
    const { openEventStream } = await import('./serverAuth');
    openEventStream('/api/x');
    expect(ctor).toHaveBeenCalledWith('/api/x');
  });

  it('with a token, reads the stream with fetch, header included and nothing in the address', async () => {
    setToken('tok');
    const f = vi.fn().mockResolvedValue(sse(['event: code\ndata: {"a"', ':1}\n\n', ': ping\n\nevent: other\r\ndata: x\r\ndata: y\r\n\r\n']));
    vi.stubGlobal('fetch', f);
    const { openEventStream } = await import('./serverAuth');
    const got: Array<[string, string]> = [];
    const s = openEventStream('/api/oauth/auth-callback-stream?state=s');
    s.addEventListener('code', (e) => got.push(['code', e.data]));
    s.addEventListener('other', (e) => got.push(['other', e.data]));
    await vi.waitFor(() => expect(got).toHaveLength(2));
    expect(got).toEqual([['code', '{"a":1}'], ['other', 'x\ny']]);
    expect(f.mock.calls[0][0]).toBe('/api/oauth/auth-callback-stream?state=s');
    expect(f.mock.calls[0][0]).not.toContain('tok');
    expect(f.mock.calls[0][1].headers[ACCESS_TOKEN_HEADER]).toBe('tok');
    s.close();
  });

  it('reports a refusal through onerror and stops when closed', async () => {
    setToken('tok');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('no', { status: 401 })));
    const { openEventStream } = await import('./serverAuth');
    const s = openEventStream('/api/x');
    const onerror = vi.fn();
    s.onerror = onerror;
    await vi.waitFor(() => expect(onerror).toHaveBeenCalledTimes(1));
    s.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(onerror).toHaveBeenCalledTimes(1);
  });
});

describe('web version (no server)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('a call to the server fails at once, without any network call', async () => {
    vi.stubEnv('VITE_APILIX_LIGHT', '1');
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    await expect(apiFetch('/api/health')).rejects.toThrow(/not available in the web version/);
    expect(f).not.toHaveBeenCalled();
  });

  it('an event stream reports an error once and never connects', async () => {
    vi.stubEnv('VITE_APILIX_LIGHT', '1');
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const { openEventStream } = await import('./serverAuth');
    const stream = openEventStream('/api/cdp/stream');
    const errors: unknown[] = [];
    stream.onerror = (e) => { errors.push(e); };
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(errors).toHaveLength(1);
    expect(f).not.toHaveBeenCalled();
    stream.close();
  });
});
