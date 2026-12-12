import { describe, it, expect } from 'vitest';
import type { AppCollection, SavedRunnerRun } from '../types';
import {
  analyzeCollectionCoverage,
  canCreateRequest,
  latestRunOf,
  parseSpecText,
  requestForOperation,
  withAddedRequest,
  MAX_SPEC_CHARS,
} from './openApiCoverage';

const yaml = `openapi: 3.0.3
info: { title: Shop, version: '1' }
servers: [{ url: 'https://api.test/v1' }]
paths:
  /users:
    get: { tags: [users], summary: List users, responses: { '200': { description: ok } } }
    post: { tags: [users], summary: Create user, responses: { '201': { description: created } } }
  /users/{id}:
    get: { tags: [users], summary: One user, responses: { '200': { description: ok }, '404': { description: nope } } }
`;

const collection = {
  _id: 'c1',
  info: { name: 'Shop' },
  item: [{ id: 'r1', name: 'List', request: { method: 'GET', url: { raw: '{{baseUrl}}/v1/users' } } }],
} as unknown as AppCollection;

describe('openApiCoverage', () => {
  it('reads a YAML specification and a JSON one', () => {
    expect(parseSpecText(yaml).openapi).toBe('3.0.3');
    expect(parseSpecText('{"openapi":"3.0.0","paths":{}}').openapi).toBe('3.0.0');
  });

  it('rejects text that is not a specification object, with a readable error', () => {
    expect(() => parseSpecText('{ nope')).toThrow(/neither valid JSON nor valid YAML/);
    expect(() => parseSpecText('- a\n- b')).toThrow(/must be an object/);
    expect(() => parseSpecText('x'.repeat(MAX_SPEC_CHARS + 1))).toThrow(/too large/);
  });

  it('computes which operations the collection covers', () => {
    const r = analyzeCollectionCoverage(yaml, collection);
    expect(r.summary).toMatchObject({ operations: 3, covered: 1, uncovered: 2 });
    expect(r.operations.find(o => o.method === 'GET' && o.path === '/users')?.covered).toBe(true);
    expect(r.operations.filter(o => !o.covered).map(o => `${o.method} ${o.path}`)).toEqual(['POST /users', 'GET /users/{id}']);
  });

  it('builds the request the specification describes for an uncovered operation', () => {
    const item = requestForOperation(yaml, 'GET', '/users/{id}');
    expect(item?.request?.method).toBe('GET');
    expect(item?.request?.url && typeof item.request.url !== 'string' ? item.request.url.raw : '').toContain('/users/');
    // a fresh id each time, never the importer's "oa:" id
    expect(item?.id).not.toMatch(/^oa:/);
    expect(requestForOperation(yaml, 'GET', '/nothing')).toBeUndefined();
  });

  it('a request added from the specification then counts as coverage', () => {
    const item = requestForOperation(yaml, 'POST', '/users')!;
    const updated = withAddedRequest(collection, item);
    expect(updated.item).toHaveLength(2);
    expect(collection.item).toHaveLength(1); // the original is not mutated
    const r = analyzeCollectionCoverage(yaml, updated);
    expect(r.operations.find(o => o.method === 'POST' && o.path === '/users')?.covered).toBe(true);
  });

  it('offers to create a request only for the methods the importer builds', () => {
    expect(canCreateRequest('post')).toBe(true);
    expect(canCreateRequest('TRACE')).toBe(false);
  });

  it('takes the most recent run of the collection', () => {
    const run = (id: string, collectionId: string, timestamp: number, executedAt?: number) =>
      ({ id, collectionId, timestamp, executedAt, name: id }) as unknown as SavedRunnerRun;
    const runs = [run('a', 'c1', 10), run('b', 'c1', 5, 30), run('c', 'other', 99)];
    expect(latestRunOf('c1', runs)?.id).toBe('b');
    expect(latestRunOf('none', runs)).toBeUndefined();
  });
});
