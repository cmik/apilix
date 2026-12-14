import { describe, it, expect } from 'vitest';
import { buildImport } from './captureImport';
import { schemaGroups } from './captureEnrich';
import type { CaptureEntry } from '../types';

let n = 0;
const e = (over: Partial<CaptureEntry>): CaptureEntry => {
  n += 1;
  return { id: `i${n}`, timestamp: n, method: 'GET', url: 'https://h.io/users/1001', requestHeaders: {}, state: 'complete', selected: true, status: 200, duration: 120, responseHeaders: { 'Content-Type': 'application/json' }, responseBody: '{"id":1001,"name":"Bob","token":"SECRETSECRET"}', ...over };
};
let ids = 0;
const base = { candidates: [], assertions: false, schemas: false, infer: async () => ({ type: 'object' }), newId: () => `n${++ids}`, existingSchemas: [] };

describe('buildImport', () => {
  it('imports plainly by default', async () => {
    const r = await buildImport([e({})], base);
    expect(r.items).toHaveLength(1);
    expect(r.items[0].apilix).toBeUndefined();
    expect(r.newSchemas).toEqual([]);
  });

  it('adds assertions from the response without copying values', async () => {
    const r = await buildImport([e({})], { ...base, assertions: true });
    const a = r.items[0].apilix?.assertions ?? [];
    expect(a.length).toBeGreaterThan(2);
    expect(a.some(x => x.type === 'status' && x.value === '200')).toBe(true);
    expect(JSON.stringify(a)).not.toContain('SECRETSECRET');
    expect(JSON.stringify(a)).not.toContain('Bob');
    expect(r.assertionCount).toBe(a.length);
  });

  it('adds one schema per endpoint and status, linked to every request of the group', async () => {
    const entries = [e({ url: 'https://h.io/users/1001' }), e({ url: 'https://h.io/users/2002' }), e({ url: 'https://h.io/users/3003', status: 404, responseBody: '{"error":"x"}' })];
    const seen: string[][] = [];
    const r = await buildImport(entries, { ...base, schemas: true, infer: async b => { seen.push(b); return { type: 'object' }; } });
    expect(r.newSchemas.map(s => s.name)).toEqual(['GET /users/{id} 200', 'GET /users/{id} 404']);
    expect(seen[0]).toHaveLength(2);
    expect(r.items[0].request?.apilix?.schemaLinks).toEqual([{ schemaId: r.newSchemas[0].id, match: '200' }]);
    expect(r.items[1].request?.apilix?.schemaLinks?.[0].schemaId).toBe(r.newSchemas[0].id);
    expect(r.items[2].request?.apilix?.schemaLinks?.[0].match).toBe('404');
  });

  it('keeps schema names unique against existing ones and survives an inference failure', async () => {
    const r = await buildImport([e({})], { ...base, schemas: true, existingSchemas: [{ id: 'x', name: 'GET /users/{id} 200', schema: {}, version: 1 }] });
    expect(r.newSchemas[0].name).toBe('GET /users/{id} 200 (2)');
    const f = await buildImport([e({})], { ...base, schemas: true, infer: async () => { throw new Error('boom'); } });
    expect(f.newSchemas).toEqual([]);
    expect(f.warnings[0]).toContain('boom');
    expect(f.items).toHaveLength(1);
  });

  it('ignores non-JSON, failed and oversized responses', () => {
    const groups = schemaGroups([e({ responseBody: '<html/>' }), e({ state: 'failed' }), e({ responseBody: 'x'.repeat(1_000_001) }), e({ responseBody: '"str"' })]);
    expect(groups).toEqual([]);
  });
});
