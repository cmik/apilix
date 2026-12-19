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

const flat = (items: AppCollection['item']): AppCollection['item'] => items.flatMap(i => [i, ...(i.item ? flat(i.item) : [])]);
const urlOf = (i: AppCollection['item'][number]) => (typeof i.request!.url === 'string' ? i.request!.url : i.request!.url.raw);

describe('withNewOperations', () => {
  it('adds the chosen requests into the folder of their tag, else a new folder or the root, and touches nothing else', () => {
    const col = imported(v1);
    const before = JSON.stringify(col);
    const ops = newOperations(v1, v2, col);
    const { collection, added } = withNewOperations(col, v2, ops.map(o => o.id), undefined);
    expect(added).toBe(3);
    expect(names(collection.item)).toEqual(['[pets]', 'GET /pets', 'POST /pets', '[owners]', 'GET /owners', '[toys]', 'GET /toys/{id}', 'GET /health']);
    expect(JSON.stringify(col)).toBe(before); // the input is not mutated
  });

  it('finds the tag folder where the user moved it, instead of creating a second one', () => {
    const col = imported(v1);
    const pets = col.item.find(i => i.name === 'pets')!;
    const moved = { ...col, item: [{ id: 'bk', name: 'Backend', item: [pets] }, ...col.item.filter(i => i !== pets)] } as unknown as AppCollection;
    const { collection } = withNewOperations(moved, v2, ['oa:POST:/pets'], undefined);
    expect(flat(collection.item).filter(i => i.item && i.name === 'pets')).toHaveLength(1);
    expect(names(collection.item)).toEqual(['[Backend]', '[pets]', 'GET /pets', 'POST /pets', '[owners]', 'GET /owners']);
  });

  it('gives the new requests fresh ids and keeps the existing ones as they were', () => {
    const col = imported(v1);
    const existingIds = flat(col.item).map(i => i.id);
    const { collection } = withNewOperations(col, v2, ['oa:GET:/health', 'oa:POST:/pets'], undefined);
    const all = flat(collection.item).map(i => i.id);
    expect(new Set(all).size).toBe(all.length);
    for (const id of existingIds) expect(all).toContain(id);
    expect(all.some(id => String(id).startsWith('oa:'))).toBe(false);
  });

  it('applies the host rewrites chosen at import', () => {
    const { collection, literalAddress } = withNewOperations(imported(v1), v2, ['oa:GET:/health'], { hostReplacements: [{ from: 'https://api.example.com', to: '{{baseUrl}}' }] });
    expect(urlOf(collection.item.find(i => i.request)!)).toBe('{{baseUrl}}/health');
    expect(literalAddress).toBe(0);
  });

  it('uses the same variable when the newer version serves from another host', () => {
    const moved = v2.replace('https://api.example.com', 'https://api2.example.org/v2');
    const { collection, literalAddress } = withNewOperations(imported(v1), moved, ['oa:GET:/health'], { hostReplacements: [{ from: 'https://api.example.com', to: '{{baseUrl}}' }] });
    expect(urlOf(collection.item.find(i => i.request)!)).toBe('{{baseUrl}}/v2/health');
    expect(literalAddress).toBe(0);
  });

  it('says how many new requests keep a fixed address when no variable can be chosen', () => {
    const none = withNewOperations(imported(v1), v2, ['oa:GET:/health'], undefined);
    expect(none.literalAddress).toBe(1);
    const two = withNewOperations(imported(v1), v2.replace('https://api.example.com', 'https://api2.example.org'), ['oa:GET:/health'], {
      hostReplacements: [{ from: 'https://x.test', to: '{{a}}' }, { from: 'https://y.test', to: '{{b}}' }],
    });
    expect(two.literalAddress).toBe(1);
  });

  it('does nothing without ids', () => {
    const col = imported(v1);
    expect(withNewOperations(col, v2, [], undefined)).toEqual({ collection: col, added: 0, literalAddress: 0 });
  });
});
