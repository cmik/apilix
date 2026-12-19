import { describe, it, expect } from 'vitest';
import type { AppCollection } from '../types';
import { newOperations, withNewOperations } from './specSync';
import { parseOpenApiSpec, assignFreshIds } from './openApiUtils';

const op = (tag?: string) => ({ ...(tag && { tags: [tag] }), responses: { '200': { description: 'ok' } } });
const spec = (paths: Record<string, Record<string, unknown>>) =>
  JSON.stringify({ openapi: '3.0.3', info: { title: 'Pets', version: '1' }, servers: [{ url: 'https://api.example.com' }], paths });

const v1 = spec({ '/pets': { get: op('pets') }, '/owners': { get: op('owners') } });
const v2 = spec({
  '/pets': { get: op('pets'), post: op('pets') },
  '/owners': { get: op('owners') },
  '/toys/{id}': { get: op('toys') },
  '/health': { get: op() },
});

function imported(text: string): AppCollection {
  const { items } = parseOpenApiSpec(text);
  return { _id: 'c1', info: { name: 'Pets', schema: '' }, item: assignFreshIds(items) } as unknown as AppCollection;
}
const names = (items: AppCollection['item']): string[] => items.flatMap(i => (i.item ? [`[${i.name}]`, ...names(i.item)] : [i.name]));

describe('newOperations', () => {
  it('lists what the newer version adds', () => {
    const ops = newOperations(v1, v2, imported(v1));
    expect(ops.map(o => `${o.method} ${o.path}`).sort()).toEqual(['GET /health', 'GET /toys/{id}', 'POST /pets']);
    expect(ops.find(o => o.path === '/toys/{id}')?.tag).toBe('toys');
  });

  it('skips operations the collection already has a request for, even with a variabilised address', () => {
    const col = imported(v1);
    col.item.push({ id: 'mine', name: 'My health', request: { method: 'GET', url: { raw: '{{baseUrl}}/health' } } } as never);
    expect(newOperations(v1, v2, col).map(o => o.path)).not.toContain('/health');
  });

  it('is empty when nothing was added', () => {
    expect(newOperations(v1, v1, imported(v1))).toEqual([]);
  });
});

describe('withNewOperations', () => {
  it('adds the chosen requests into the folder of their tag, else a new folder or the root, and touches nothing else', () => {
    const col = imported(v1);
    const before = JSON.stringify(col);
    const ops = newOperations(v1, v2, col);
    const { collection, added } = withNewOperations(col, v2, ops.map(o => o.id), undefined);
    expect(added).toBe(3);
    const pets = collection.item.find(i => i.name === 'pets')!;
    expect(pets.item!.length).toBe(2); // GET kept, POST joined it
    expect(names(collection.item)).toEqual(expect.arrayContaining(['[toys]']));
    expect(collection.item.some(i => i.request && /health/.test(String(i.request.url && (typeof i.request.url === 'string' ? i.request.url : i.request.url.raw))))).toBe(true);
    expect(JSON.stringify(col)).toBe(before); // the input is not mutated
    expect(pets.item!.find(i => i.name === 'GET /pets' || i.request?.method === 'GET')).toBeDefined();
  });

  it('gives the new requests fresh ids and keeps the existing ones as they were', () => {
    const col = imported(v1);
    const existingIds = new Set(names(col.item).length ? col.item.flatMap(i => [i.id, ...(i.item ?? []).map(c => c.id)]) : []);
    const { collection } = withNewOperations(col, v2, ['oa:GET:/health'], undefined);
    const all = collection.item.flatMap(i => [i.id, ...(i.item ?? []).map(c => c.id)]);
    expect(new Set(all).size).toBe(all.length);
    for (const id of existingIds) expect(all).toContain(id);
    expect(all.some(id => String(id).startsWith('oa:'))).toBe(false);
  });

  it('applies the host rewrites chosen at import', () => {
    const { collection } = withNewOperations(imported(v1), v2, ['oa:GET:/health'], { hostReplacements: [{ from: 'https://api.example.com', to: '{{baseUrl}}' }] });
    const added = collection.item.find(i => i.request)!;
    const url = typeof added.request!.url === 'string' ? added.request!.url : added.request!.url.raw;
    expect(url).toBe('{{baseUrl}}/health');
  });

  it('does nothing without ids', () => {
    const col = imported(v1);
    expect(withNewOperations(col, v2, [], undefined)).toEqual({ collection: col, added: 0 });
  });
});
