// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { checkSpecUpdate, describeSummary, fetchSpecText } from './specUpdates';
import { getSpecSlot, rememberSpec, setSpecSource } from './specMemory';

const WS = 'ws1';
const spec = (paths: string[]) => JSON.stringify({
  openapi: '3.0.3',
  info: { title: 'T', version: '1' },
  paths: Object.fromEntries(paths.map(p => [p, { get: { responses: { '200': { description: 'ok' } } } }])),
});

function fakeFetch(body: string, init: { status?: number; headers?: Record<string, string> } = {}): typeof fetch {
  return (async () => new Response(body, { status: init.status ?? 200, headers: init.headers })) as unknown as typeof fetch;
}

beforeEach(() => localStorage.clear());

describe('fetchSpecText', () => {
  it('refuses anything but http(s) and a bad address', async () => {
    await expect(fetchSpecText('file:///etc/passwd', fakeFetch('x'))).rejects.toThrow('http and https');
    await expect(fetchSpecText('nonsense', fakeFetch('x'))).rejects.toThrow('not a valid URL');
  });
  it('refuses an error status, a huge answer, and what is not a specification', async () => {
    await expect(fetchSpecText('https://a.test/x', fakeFetch('no', { status: 404 }))).rejects.toThrow('HTTP 404');
    await expect(fetchSpecText('https://a.test/x', fakeFetch('{}', { headers: { 'content-length': '99999999' } }))).rejects.toThrow('too large');
    await expect(fetchSpecText('https://a.test/x', fakeFetch('x'.repeat(5_000_001)))).rejects.toThrow('too large');
    await expect(fetchSpecText('https://a.test/x', fakeFetch('<html></html>'))).rejects.toThrow();
    await expect(fetchSpecText('https://a.test/x', fakeFetch('{"hello":1}'))).rejects.toThrow('OpenAPI or Swagger');
  });
  it('returns a specification as text', async () => {
    const text = spec(['/a']);
    await expect(fetchSpecText('https://a.test/x', fakeFetch(text))).resolves.toBe(text);
  });
});

describe('checkSpecUpdate', () => {
  function setup(text = spec(['/a', '/b'])) {
    rememberSpec(WS, 'c1', { name: 'api', text }, 1);
    setSpecSource(WS, 'c1', { url: 'https://a.test/openapi.json' });
  }

  it('does nothing without a source', async () => {
    rememberSpec(WS, 'c1', { name: 'api', text: spec(['/a']) });
    expect(await checkSpecUpdate(WS, 'c1', fakeFetch('x'))).toEqual({ status: 'no-source' });
    expect(await checkSpecUpdate(WS, 'zzz', fakeFetch('x'))).toEqual({ status: 'no-source' });
  });

  it('reports an unchanged source and clears an old pending version', async () => {
    setup();
    expect(await checkSpecUpdate(WS, 'c1', fakeFetch(spec(['/a', '/b', '/c'])))).toMatchObject({ status: 'changed' });
    expect(getSpecSlot(WS, 'c1')?.pending).toBeDefined();
    expect(await checkSpecUpdate(WS, 'c1', fakeFetch(spec(['/a', '/b'])))).toEqual({ status: 'unchanged' });
    expect(getSpecSlot(WS, 'c1')?.pending).toBeUndefined();
  });

  it('counts new and removed operations, and keeps the newer version aside without touching the current one', async () => {
    setup();
    const newer = spec(['/a', '/c', '/d']);
    const r = await checkSpecUpdate(WS, 'c1', fakeFetch(newer));
    expect(r).toMatchObject({ status: 'changed', summary: { added: 2, removed: 1 } });
    const slot = getSpecSlot(WS, 'c1')!;
    expect(slot.pending?.text).toBe(newer);
    expect(slot.current.text).toBe(spec(['/a', '/b']));
    expect(describeSummary({ added: 2, removed: 1, other: 0, breaking: 1 })).toBe('2 new, 1 removed');
  });

  it('treats a reformatted but equivalent document as unchanged', async () => {
    setup();
    expect(await checkSpecUpdate(WS, 'c1', fakeFetch(JSON.stringify(JSON.parse(spec(['/a', '/b'])), null, 4)))).toEqual({ status: 'unchanged' });
    expect(getSpecSlot(WS, 'c1')?.pending).toBeUndefined();
  });

  it('turns a failure into an error result and leaves the slot as it was', async () => {
    setup();
    const failing = (async () => { throw new Error('network down'); }) as unknown as typeof fetch;
    expect(await checkSpecUpdate(WS, 'c1', failing)).toEqual({ status: 'error', message: 'network down' });
    expect(await checkSpecUpdate(WS, 'c1', fakeFetch('', { status: 500 }))).toMatchObject({ status: 'error' });
    expect(getSpecSlot(WS, 'c1')?.pending).toBeUndefined();
  });

  it('measures from the version the collection was built from, not from a file loaded in the window', async () => {
    rememberSpec(WS, 'c1', { name: 'api', text: spec(['/a']) }, 1);
    setSpecSource(WS, 'c1', { url: 'https://a.test/openapi.json', fromImport: true });
    rememberSpec(WS, 'c1', { name: 'looked at', text: spec(['/a', '/b']) }, 2); // loaded to see the changes
    const r = await checkSpecUpdate(WS, 'c1', fakeFetch(spec(['/a', '/b'])));
    expect(r).toMatchObject({ status: 'changed', summary: { added: 1 } });
    expect(getSpecSlot(WS, 'c1')?.pending?.text).toBe(spec(['/a', '/b']));
  });

  it('does not rewrite the newer version it already knows, and says so', async () => {
    setup();
    const newer = spec(['/a', '/b', '/c']);
    expect(await checkSpecUpdate(WS, 'c1', fakeFetch(newer))).toMatchObject({ status: 'changed', known: false });
    const savedAt = getSpecSlot(WS, 'c1')!.pending!.savedAt;
    await new Promise(r => setTimeout(r, 5));
    expect(await checkSpecUpdate(WS, 'c1', fakeFetch(newer))).toMatchObject({ status: 'changed', known: true });
    expect(getSpecSlot(WS, 'c1')!.pending!.savedAt).toBe(savedAt);
  });

  it('ignores an answer when the address changed while it was being read', async () => {
    setup();
    const slow = (async () => {
      setSpecSource(WS, 'c1', { url: 'https://other.test/openapi.json' });
      return new Response(spec(['/a', '/z']));
    }) as unknown as typeof fetch;
    expect(await checkSpecUpdate(WS, 'c1', slow)).toEqual({ status: 'unchanged' });
    expect(getSpecSlot(WS, 'c1')?.pending).toBeUndefined();
  });
});
