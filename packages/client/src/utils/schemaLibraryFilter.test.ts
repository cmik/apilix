import { describe, it, expect } from 'vitest';
import type { ResponseSchema } from '../types';
import { filterSchemas, schemaKeywords, countSchemaUsage, schemasInUse, DEFAULT_SCHEMA_FILTERS, hasActiveSchemaFilters } from './schemaLibraryFilter';

const s = (id: string, name: string, extra: Partial<ResponseSchema> = {}): ResponseSchema =>
  ({ id, name, schema: { type: 'object' }, version: 1, ...extra });
const none = new Map<string, number>();

describe('filterSchemas', () => {
  const list = [
    s('1', 'User', { schema: { type: 'object', properties: { email: { type: 'string' }, address: { $ref: 'Address' } } }, updatedAt: '2026-01-01T00:00:00Z' }),
    s('2', 'Order', { description: 'A purchase', source: 'inferred', updatedAt: '2026-03-01T00:00:00Z' }),
    s('3', 'address', { source: 'manual', updatedAt: '2026-02-01T00:00:00Z' }),
  ];

  it('searches name, description and property names, case-insensitively', () => {
    const f = (query: string) => filterSchemas(list, { ...DEFAULT_SCHEMA_FILTERS, query }, none).map(x => x.id);
    expect(f('USER')).toEqual(['1']);
    expect(f('purchase')).toEqual(['2']);
    expect(f('email')).toEqual(['1']);
    expect(f('address')).toEqual(['3', '1']); // by name, and referenced by User
  });

  it('filters on source (a schema without one counts as manual) and usage', () => {
    const usage = new Map([['1', 2]]);
    expect(filterSchemas(list, { ...DEFAULT_SCHEMA_FILTERS, source: 'inferred' }, usage).map(x => x.id)).toEqual(['2']);
    expect(filterSchemas(list, { ...DEFAULT_SCHEMA_FILTERS, source: 'manual' }, usage).map(x => x.id)).toEqual(['3', '1']);
    expect(filterSchemas(list, { ...DEFAULT_SCHEMA_FILTERS, usage: 'used' }, usage).map(x => x.id)).toEqual(['1']);
    expect(filterSchemas(list, { ...DEFAULT_SCHEMA_FILTERS, usage: 'unused' }, usage).map(x => x.id)).toEqual(['3', '2']);
  });

  it('sorts by name, by last update, by number of requests', () => {
    expect(filterSchemas(list, DEFAULT_SCHEMA_FILTERS, none).map(x => x.id)).toEqual(['3', '2', '1']);
    expect(filterSchemas(list, { ...DEFAULT_SCHEMA_FILTERS, sort: 'updated' }, none).map(x => x.id)).toEqual(['2', '3', '1']);
    expect(filterSchemas(list, { ...DEFAULT_SCHEMA_FILTERS, sort: 'usage' }, new Map([['2', 5], ['1', 1]])).map(x => x.id)).toEqual(['2', '1', '3']);
  });

  it('reports whether a filter is on', () => {
    expect(hasActiveSchemaFilters(DEFAULT_SCHEMA_FILTERS)).toBe(false);
    expect(hasActiveSchemaFilters({ ...DEFAULT_SCHEMA_FILTERS, query: ' x ' })).toBe(true);
    expect(hasActiveSchemaFilters({ ...DEFAULT_SCHEMA_FILTERS, sort: 'usage' })).toBe(false);
  });
});

describe('schemaKeywords', () => {
  it('stays bounded on a deep or huge schema and ignores __proto__', () => {
    let deep: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < 5000; i++) deep = { type: 'array', items: deep };
    expect(() => schemaKeywords(deep)).not.toThrow();
    const wide = { properties: Object.fromEntries(Array.from({ length: 50000 }, (_, i) => [`p${i}`, { type: 'string' }])) };
    expect(schemaKeywords(wide).length).toBeLessThanOrEqual(2002);
    expect(schemaKeywords(JSON.parse('{"properties":{"__proto__":{"properties":{"x":{}}}}}'))).toContain('x');
  });

  it('finds properties under $defs and if/then, skips local pointers, keeps names apart', () => {
    const schema = { $defs: { Item: { properties: { sku: {} } } }, if: { properties: { kind: {} } }, then: { $ref: '#/$defs/Item' }, properties: { email: {}, address: { $ref: 'Address' } } };
    expect(schemaKeywords(schema).sort()).toEqual(['address', 'address', 'email', 'kind', 'sku']);
    const hit = (q: string) => filterSchemas([s('1', 'X', { schema })], { ...DEFAULT_SCHEMA_FILTERS, query: q }, none).length;
    expect(hit('sku')).toBe(1);
    expect(hit('email address')).toBe(0);
    expect(hit('defs')).toBe(0);
  });

  it('caches the words of a schema object', () => {
    const schema = { properties: { a: {} } };
    expect(schemaKeywords(schema)).toBe(schemaKeywords(schema));
  });
});

describe('countSchemaUsage', () => {
  it('counts links at any depth, skips items without an id and malformed entries', () => {
    const link = (id: string, itemId = 'r') => ({ id: itemId, request: { apilix: { schemaLinks: [{ schemaId: id }] } } });
    const counts = countSchemaUsage([{ item: [link('a'), { item: [link('a'), link('b'), link('c', '')] }, null, { id: 'x', request: { apilix: { schemaLinks: 'nope' } } }] }]);
    expect(counts.get('a')).toBe(2);
    expect(counts.get('b')).toBe(1);
    expect(counts.has('c')).toBe(false);
  });
});

describe('schemasInUse', () => {
  it('counts a schema referenced by a used one, or named in a matchSchema script', () => {
    const schemas = [
      s('u', 'User', { schema: { properties: { address: { $ref: 'Address' } } } }),
      s('a', 'Address'),
      s('s', 'Scripted'),
      s('x', 'Orphan'),
    ];
    const col = {
      item: [
        { id: 'r1', request: { apilix: { schemaLinks: [{ schemaId: 'u' }] } } },
        { id: 'r2', event: [{ listen: 'test', script: { exec: ["apx.expect(apx.response.json()).to.matchSchema('Scripted')"] } }] },
      ],
    };
    expect([...schemasInUse([col], schemas)].sort()).toEqual(['a', 's', 'u']);
    const unused = filterSchemas(schemas, { ...DEFAULT_SCHEMA_FILTERS, usage: 'unused' }, countSchemaUsage([col]), schemasInUse([col], schemas));
    expect(unused.map(x => x.id)).toEqual(['x']);
  });
});
