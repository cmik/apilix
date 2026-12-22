// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeRequest, flattenItemsWithScripts } from './requestEngine';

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

  it('flattens folders with their scripts, like the server engine', () => {
    const items = [{ name: 'F', event: [{ listen: 'prerequest', script: { exec: ['a()'] } }], item: [{ id: 'r', name: 'r', request: { method: 'GET', url: 'x' }, event: [{ listen: 'prerequest', script: { exec: ['b()'] } }] }] }];
    const [flat] = flattenItemsWithScripts(items, [{ listen: 'prerequest', script: { exec: ['c()'] } }]);
    const pre = flat.event.find((e: { listen: string }) => e.listen === 'prerequest');
    expect(pre.script.exec).toEqual(['c()', '', 'a()', '', 'b()']);
  });
});
