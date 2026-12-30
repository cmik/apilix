// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildVariables, executeRequest, flattenItemsWithScripts, setRunSignal, WIRE_TEXT } from './requestEngine';
import * as server from '../../../../core/src/request-engine.js';

afterEach(() => { vi.unstubAllGlobals(); });

describe('request engine stand-in for the browser Runner', () => {
  it('sends through the browser engine with the variables of the run and the row of the iteration', async () => {
    const fn = vi.fn().mockImplementation(async () => new Response('{}'));
    vi.stubGlobal('fetch', fn);
    const item = { id: 'a', name: 'a', request: { method: 'GET', url: { raw: '{{base}}/u/{{id}}' } } } as never;
    const r = await executeRequest(item, { environment: { base: 'https://a.test' }, dataRow: { id: '7' }, collectionVariables: {}, globals: {}, iteration: 2 });
    expect(fn.mock.calls[0][0]).toBe('https://a.test/u/7');
    expect(r.status).toBe(200);
    expect(r.updatedEnvironment).toEqual({ base: 'https://a.test' });
  });

  it('keeps the scopes the runner hands over when the request cannot be sent', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const item = { id: 'a', name: 'a', request: { method: 'GET', url: 'https://a.test' } } as never;
    const r = await executeRequest(item, { environment: { e: '1' }, collectionVariables: { c: '2' }, globals: { g: '3' } });
    expect(r.status).toBe(0);
    expect([r.updatedEnvironment, r.updatedCollectionVariables, r.updatedGlobals]).toEqual([{ e: '1' }, { c: '2' }, { g: '3' }]);
  });

  it('has the variables of the server, and the response as it was received', async () => {
    const [env, coll, globals, row] = ['env', 'coll', 'globals', 'row'].map((who, i) => Object.fromEntries(['a', 'b', 'c', 'd'].slice(0, [2, 3, 4, 1][i]).map(k => [k, who])));
    const defaults = [{ key: 'd', value: 'x' }, { key: 'e', value: 'default' }, { key: 'f', value: 'off', disabled: true }];
    expect(buildVariables(env, coll, globals, row, defaults)).toEqual(server.buildVariables(env, coll, globals, row, defaults));
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('{"id":12345678901234567890}', { headers: { 'content-type': 'application/json' } })));
    const r = await executeRequest({ id: 'a', name: 'a', request: { method: 'GET', url: 'https://a.test' } } as never, {}) as unknown as Record<symbol, string>;
    expect(r[WIRE_TEXT]).toBe('{"id":12345678901234567890}');
    expect(Object.getOwnPropertySymbols({ ...r })).toEqual([]);
  });

  it('a request of a flow is stopped by its own signal, not by the Stop of the Runner', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_url, { signal }) => { if (signal.aborted) throw new DOMException('x', 'AbortError'); return new Response('{}'); }));
    const item = { id: 'a', name: 'a', request: { method: 'GET', url: 'https://a.test' } } as never;
    setRunSignal(AbortSignal.abort());
    try {
      expect((await executeRequest(item, { signal: new AbortController().signal })).status).toBe(200);
      expect((await executeRequest(item, { signal: AbortSignal.abort() })).error).toBe('Cancelled');
      expect((await executeRequest(item, {})).error).toBe('Cancelled');
    } finally { setRunSignal(undefined); }
  });

  it('a request does not take more than the time left to the block that sends it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url, { signal }) => new Promise((_ok, no) => signal.addEventListener('abort', () => no(new DOMException('x', 'AbortError'))))));
    const item = { id: 'a', name: 'a', request: { method: 'GET', url: 'https://a.test', requestSettings: { timeout: 0 } } } as never;
    expect((await executeRequest(item, { maxTimeout: 30 })).error).toBe('Timed out after 30 ms');
  });

  it('a request that is late because of its script is not sent', async () => {
    const fn = vi.fn().mockImplementation(async (_url, { signal }) => { if (signal.aborted) throw new DOMException('x', 'AbortError'); return new Response('{}'); });
    vi.stubGlobal('fetch', fn);
    const now = Date.now();
    let calls = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + (calls++ ? 5000 : 0));
    try {
      const item = { id: 'a', name: 'a', request: { method: 'GET', url: 'https://a.test' } } as never;
      expect((await executeRequest(item, { maxTimeout: 1000 })).error).toBe('Timed out after 1000 ms');
      expect(fn.mock.calls[0][1].signal.aborted).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it('flattens folders with their scripts, like the server engine', () => {
    const items = [{ name: 'F', event: [{ listen: 'prerequest', script: { exec: ['a()'] } }], item: [{ id: 'r', name: 'r', request: { method: 'GET', url: 'x' }, event: [{ listen: 'prerequest', script: { exec: ['b()'] } }] }] }];
    const [flat] = flattenItemsWithScripts(items, [{ listen: 'prerequest', script: { exec: ['c()'] } }]);
    const pre = flat.event.find((e: { listen: string }) => e.listen === 'prerequest');
    expect(pre.script.exec).toEqual(['c()', '', 'a()', '', 'b()']);
  });
});
