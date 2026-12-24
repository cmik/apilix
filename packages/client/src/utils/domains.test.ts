import { describe, expect, it } from 'vitest';
import { allowedDomainsFor, collectionDomains, mergeDomains } from './domains';
import type { AppCollection } from '../types';

const col = {
  _id: 'c', info: { name: 'c' },
  variable: [{ key: 'other', value: 'https://cdn.example.org/x' }],
  item: [
    { name: 'a', request: { method: 'GET', url: { raw: '{{base}}/a' } } },
    { name: 'f', item: [{ name: 'b', request: { method: 'GET', url: { raw: 'http://localhost:3000/b' } } }] },
    { name: 'p', request: { method: 'GET', url: 'https://path.example.com/users/{{userId}}' } },
    { name: 'h', request: { method: 'GET', url: { protocol: 'https', host: ['parts', 'example', 'com'], path: ['x'] } } },
    { name: 'u', request: { method: 'GET', url: { raw: '{{unknown}}/a' } } },
  ],
} as unknown as AppCollection;
const env = (base: string) => ({ _id: base, name: base, values: [{ key: 'base', value: base, enabled: true }] });

describe('domains', () => {
  it('collects the domains written in a collection, for every environment', () => {
    expect(collectionDomains(col, [env('https://api.example.com'), env('https://staging.example.com')], {}).sort())
      .toEqual(['api.example.com', 'cdn.example.org', 'localhost:3000', 'parts.example.com', 'path.example.com', 'staging.example.com']);
  });

  it('gives no list when the check is off, an empty one for a new collection', () => {
    expect(allowedDomainsFor({ checkDomains: false }, 'c')).toBeUndefined();
    expect(allowedDomainsFor({}, 'c')).toEqual([]);
    expect(allowedDomainsFor({ allowedDomains: { c: ['a.test'] } }, 'c')).toEqual(['a.test']);
  });

  it('merges valid entries only', () => {
    expect(mergeDomains(['a.test'], ['https://B.test/x', '*', 'a.test'])).toEqual(['a.test', 'b.test']);
  });
});
