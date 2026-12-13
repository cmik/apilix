import { describe, it, expect } from 'vitest';
import type { AppCollection } from '../types';
import { addedOperations, changesToMarkdown, diffSpecTexts, impactOnCollection } from './specChanges';

const v1 = `openapi: 3.0.3
info: { title: Shop, version: '1.0' }
paths:
  /users:
    get: { responses: { '200': { description: ok } } }
  /users/{id}:
    get: { responses: { '200': { description: ok }, '404': { description: nope } } }
    delete: { responses: { '204': { description: gone } } }
`;
const v2 = `openapi: 3.0.3
info: { title: Shop, version: '2.0' }
paths:
  /users:
    get:
      parameters: [{ name: tenant, in: header, required: true, schema: { type: string } }]
      responses: { '200': { description: ok } }
  /users/{userId}:
    get: { parameters: [{ name: userId, in: path, required: true, schema: { type: string } }], responses: { '200': { description: ok } } }
  /orders:
    get: { responses: { '200': { description: ok } } }
    post: { responses: { '201': { description: created } } }
`;
const request = (id: string, name: string, method: string, url: string) => ({ id, name, request: { method, url: { raw: url } } });
const collection = {
  _id: 'c1', info: { name: 'Shop' },
  item: [request('a', 'List users', 'GET', '{{base}}/users'), request('b', 'Delete user', 'DELETE', '{{base}}/users/7'), request('c', 'List orders', 'GET', '{{base}}/orders')],
} as unknown as AppCollection;

describe('specChanges', () => {
  it('compares two texts and says which one is unreadable', () => {
    const d = diffSpecTexts(v1, v2);
    expect(d.old.version).toBe('1.0');
    expect(d.new.version).toBe('2.0');
    expect(d.summary.breaking).toBeGreaterThan(0);
    expect(() => diffSpecTexts('{ nope', v2)).toThrow(/The older version: .*neither valid JSON nor valid YAML/);
    expect(() => diffSpecTexts(v1, 'foo: bar')).toThrow(/new document is not a recognised/);
  });

  it('lists the requests of the collection that a change touches', () => {
    const d = diffSpecTexts(v1, v2);
    const impacts = impactOnCollection(d, v1, collection);
    expect(impacts).toHaveLength(d.changes.length);
    const at = (code: string, method?: string) => impacts[d.changes.findIndex(c => c.code === code && (!method || c.method === method))];
    expect(at('operation-removed', 'DELETE').map(r => r.name)).toEqual(['Delete user']);
    expect(at('required-parameter-added').map(r => r.name)).toEqual(['List users']);
    expect(impacts[d.changes.findIndex(c => !c.method)] ?? []).toEqual([]); // API-level change: nobody
  });

  it('finds the new operations and whether the collection has a request for them', () => {
    const d = diffSpecTexts(v1, v2);
    expect(addedOperations(d, v2, collection)).toEqual([
      { method: 'GET', path: '/orders', covered: true },
      { method: 'POST', path: '/orders', covered: false },
    ]);
  });

  it('writes the comparison as Markdown, with the requests it touches', () => {
    const d = diffSpecTexts(v1, v2);
    const md = changesToMarkdown(d, impactOnCollection(d, v1, collection));
    expect(md).toMatch(/^# Shop 1\.0 → Shop 2\.0/);
    expect(md).toContain('## Breaking changes');
    expect(md).toContain('- `DELETE /users/{userId}`'.replace('{userId}', '{id}'));
    expect(md).toContain('used by: Delete user');
    expect(changesToMarkdown(diffSpecTexts(v1, v1))).toBe('# Shop 1.0 → Shop 1.0\n\n0 breaking, 0 warning(s), 0 other change(s).\n');
  });
});
