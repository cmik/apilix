import { describe, it, expect } from 'vitest';
import { suggestAssertions, itemAssertions, withItemAssertions } from './itemAssertions';
import { evaluateAssertions } from '@apilix/core/assertions';
import type { CollectionItem } from '../types';

describe('suggestAssertions', () => {
  const body = JSON.stringify({
    id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', name: 'Ada Lovelace', email: 'ada@x.io', age: 36, active: true,
    tags: ['a'], empty: [], profile: { city: 'London', since: '2020-01-02' }, 'weird key': 1, token: 'sk-SECRET-VALUE',
  });
  const response = { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' }, body, responseTime: 120 };
  const out = suggestAssertions(response);

  it('describes status, content type and a time limit with room to spare', () => {
    expect(out[0]).toEqual({ type: 'status', op: 'equals', value: '200' });
    expect(out[1]).toEqual({ type: 'header', op: 'contains', name: 'content-type', value: 'application/json' });
    expect(out[2]).toEqual({ type: 'time', op: 'lt', value: '500' });
    expect(suggestAssertions({ ...response, responseTime: 900 })[2]).toEqual({ type: 'time', op: 'lt', value: '3000' });
  });

  it('types the fields and recognises formats, one level into objects', () => {
    const has = (path: string, op: string, value: string) => expect(out).toContainEqual({ type: 'json', op, path, value });
    has('id', 'type', 'string'); has('id', 'format', 'uuid');
    has('email', 'format', 'email');
    has('age', 'type', 'number'); has('active', 'type', 'boolean');
    has('tags', 'type', 'array'); has('tags', 'length-gt', '0');
    has('profile', 'type', 'object'); has('profile.city', 'type', 'string'); has('profile.since', 'format', 'iso-date');
    expect(out.some(a => a.path === 'weird key')).toBe(false);
  });

  it('never copies a value into the collection', () => {
    expect(JSON.stringify(out)).not.toContain('SECRET');
    expect(JSON.stringify(out)).not.toContain('Ada');
  });

  it('the suggestions pass on the response they come from', () => {
    const results = evaluateAssertions(out, response);
    expect(results.length).toBe(out.length);
    expect(results.filter(r => !r.passed)).toEqual([]);
  });

  it('is bounded and copes with non-JSON, arrays and scalars', () => {
    const big = JSON.stringify(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i])));
    expect(suggestAssertions({ status: 200, body: big }).length).toBeLessThanOrEqual(25);
    expect(suggestAssertions({ status: 204, body: '' })).toEqual([{ type: 'status', op: 'equals', value: '204' }]);
    expect(suggestAssertions({ status: 200, body: '<html>' })).toHaveLength(1);
    expect(suggestAssertions({ status: 200, body: '[1,2]' }).slice(1)).toEqual([
      { type: 'json', op: 'type', path: '$', value: 'array' }, { type: 'json', op: 'length-gt', path: '$', value: '0' },
    ]);
  });
});

describe('item helpers', () => {
  it('reads, sets and clears assertions without touching other apilix data', () => {
    const item = { id: 'r', name: 'R', apilix: { tags: ['a'] }, request: { method: 'GET', url: { raw: 'x' } } } as CollectionItem;
    const set = withItemAssertions(item, [{ type: 'time', op: 'lt', value: '5' }]);
    expect(itemAssertions(set)).toEqual([{ type: 'time', op: 'lt', value: '5' }]);
    expect(set.apilix!.tags).toEqual(['a']);
    expect(withItemAssertions(set, []).apilix).toEqual({ tags: ['a'] });
    expect(withItemAssertions({ ...item, apilix: undefined } as CollectionItem, []).apilix).toBeUndefined();
    expect(itemAssertions(null)).toEqual([]);
  });
});
