import { describe, it, expect } from 'vitest';
import { globMatch, sanitizeRules } from './captureRules';
import { detectCandidates } from './captureVariables';
import { withoutBrowserHeaders, isBrowserHeader, entryToCollectionItem } from './captureConvert';
import { buildImport } from './captureImport';
import { httpRequests, requestsToEntries, variabilizeTree } from './collectionVariabilize';
import type { CaptureEntry, CollectionItem } from '../types';

let n = 0;
const e = (over: Partial<CaptureEntry>): CaptureEntry => { n += 1; return { id: `r${n}`, timestamp: n, method: 'GET', url: 'https://api.acme.io/x', requestHeaders: {}, state: 'complete', selected: true, status: 200, ...over }; };

describe('globMatch', () => {
  it('matches case-insensitively with * wildcards', () => {
    expect(globMatch('X-Api-Key', 'x-api-key')).toBe(true);
    expect(globMatch('x-*-token', 'X-Csrf-Token')).toBe(true);
    expect(globMatch('*id', 'userId')).toBe(true);
    expect(globMatch('tenant', 'tenants')).toBe(false);
    expect(globMatch('a*b*c', 'aXXbYYc')).toBe(true);
    expect(globMatch('a*b*c', 'aXXbYY')).toBe(false);
  });
  it('stays fast on a hostile pattern and text', () => {
    const t = Date.now();
    expect(globMatch('*a*a*a*a*a*a*a*a*b', 'a'.repeat(200))).toBe(false);
    expect(Date.now() - t).toBeLessThan(200);
  });
});

describe('sanitizeRules', () => {
  it('drops malformed rules and bounds the list', () => {
    const rules = sanitizeRules([
      { id: 'a', where: 'header', key: 'x-tenant', variable: 'tenant', secret: false, enabled: true },
      { key: '', variable: 'v' }, { key: '***', variable: 'v' }, { key: 'k', variable: 'bad name' }, null, 'x',
      { key: 'k', variable: 'ok', where: 'nowhere' },
    ]);
    expect(rules.map(r => r.variable)).toEqual(['tenant', 'ok']);
    expect(rules[1].where).toBe('any');
    expect(sanitizeRules('nope')).toEqual([]);
    expect(sanitizeRules(Array.from({ length: 500 }, (_, i) => ({ key: `k${i}`, variable: `v${i}` }))).length).toBe(100);
  });
});

describe('rules in detection', () => {
  const rules = sanitizeRules([{ id: '1', where: 'header', key: 'x-tenant', variable: 'tenant', secret: false, enabled: true }, { id: '2', where: 'query', key: 'sig*', variable: 'signature', secret: true, enabled: true }]);
  it('proposes a short value that no heuristic would', () => {
    const c = detectCandidates([e({ url: 'https://h.io/a?sig1=abc', requestHeaders: { 'X-Tenant': 'acme' } })], rules);
    expect(c.find(x => x.value === 'acme')).toMatchObject({ name: 'tenant', secret: false, mode: 'env' });
    expect(c.find(x => x.value === 'abc')).toMatchObject({ name: 'signature', secret: true, mode: 'secret' });
  });
  it('ignores disabled rules and a rule limited to another place', () => {
    const off = rules.map(r => ({ ...r, enabled: false }));
    expect(detectCandidates([e({ requestHeaders: { 'X-Tenant': 'acme' } })], off).some(x => x.value === 'acme')).toBe(false);
    expect(detectCandidates([e({ url: 'https://h.io/a?x-tenant=acme' })], rules).some(x => x.value === 'acme')).toBe(false);
  });
});

describe('browser headers', () => {
  it('removes what a browser adds and keeps the rest', () => {
    expect(['User-Agent', 'sec-ch-ua', 'Accept-Language', 'Referer', ':authority'].every(h => isBrowserHeader(h))).toBe(true);
    expect(['Content-Type', 'Authorization', 'X-Api-Key'].some(h => isBrowserHeader(h))).toBe(false);
    const item = entryToCollectionItem(e({ requestHeaders: { 'user-agent': 'x', 'content-type': 'application/json', 'x-api-key': 'k' } }), 'i');
    expect(withoutBrowserHeaders(item).request?.header?.map(h => h.key)).toEqual(['content-type', 'x-api-key']);
  });
  it('is an import option, off by default', async () => {
    const base = { candidates: [], assertions: false, schemas: false, infer: async () => ({}), newId: () => 'i', existingSchemas: [] };
    const entry = e({ requestHeaders: { 'user-agent': 'x', 'x-api-key': 'k' } });
    expect((await buildImport([entry], base)).items[0].request?.header).toHaveLength(2);
    expect((await buildImport([entry], { ...base, dropBrowserHeaders: true })).items[0].request?.header).toHaveLength(1);
  });
});

describe('variabilize a saved collection', () => {
  const req = (id: string, url: string, over: object = {}): CollectionItem => ({ id, name: id, request: { method: 'GET', url: { raw: url }, header: [{ key: 'Authorization', value: 'Bearer abcdef123456.ghijkl789012.mnopqr345678' }], ...over } as CollectionItem['request'] & object });
  const tree: CollectionItem[] = [
    req('a', 'https://api.acme.io/v1/users?tenant=acme-prod'),
    { id: 'f', name: 'F', item: [req('b', 'https://api.acme.io/v1/orders?tenant=acme-prod'), { id: 'g', name: 'G', request: { method: 'GRPC', url: 'x', requestType: 'grpc' } as CollectionItem['request'] }] },
  ];

  it('lists only the HTTP requests and builds entries from them', () => {
    const reqs = httpRequests(tree);
    expect(reqs.map(r => r.id)).toEqual(['a', 'b']);
    expect(requestsToEntries(reqs)[0].requestHeaders.Authorization).toContain('Bearer');
  });

  it('replaces values in the tree by id, leaves other requests alone, reports what changed', () => {
    const cands = detectCandidates(requestsToEntries(httpRequests(tree)));
    const token = cands.find(c => c.value === 'abcdef123456.ghijkl789012.mnopqr345678')!;
    expect(token).toBeDefined();
    const r = variabilizeTree(tree, [token, ...cands.filter(c => c.kind === 'param' || c.kind === 'host')]);
    const a = r.tree[0].request!;
    expect(a.header?.[0].value).toBe('Bearer {{token}}');
    expect(JSON.stringify(r.tree[1].item![0].request)).toContain('{{token}}');
    expect(r.tree[1].item![1]).toBe(tree[1].item![1]);
    expect(r.changed).toHaveLength(2);
    expect(r.envValues.some(v => v.key === 'token' && v.secret)).toBe(true);
  });

  it('a manual find-and-replace value works on a saved request that starts with a variable', () => {
    const t = [req('c', '{{host}}/v1/users?tenant=acme-prod')];
    const r = variabilizeTree(t, [{ id: 'm', value: 'acme-prod', name: 'tenant', kind: 'custom', reason: '', occurrences: [], secret: false, mode: 'env', enabled: true }]);
    expect((r.tree[0].request!.url as { raw: string }).raw).toBe('{{host}}/v1/users?tenant={{tenant}}');
  });

  it('turns a capture choice into an environment value (no response to read)', () => {
    const t = [req('c', 'https://h.io/a?code=zzzzzz-123')];
    const r = variabilizeTree(t, [{ id: 'm', value: 'zzzzzz-123', name: 'code', kind: 'custom', reason: '', occurrences: [], secret: false, mode: 'capture', enabled: true, source: { entryId: 'x', path: ['c'] } }]);
    expect(r.envValues).toEqual([{ key: 'code', value: 'zzzzzz-123', secret: false }]);
  });
});

describe('review fixes (rules and collections)', () => {
  const rule = (over: object) => sanitizeRules([{ id: 'r', where: 'any', key: 'id', variable: 'theId', secret: false, enabled: true, ...over }]);

  it('a rule ignores short values, flags and small numbers', () => {
    const c = detectCandidates([e({ method: 'POST', requestHeaders: { 'content-type': 'application/json' }, requestBody: '{"id":1,"page":1,"ok":true,"x":{"id":"abc-777"}}' })], rule({}));
    expect(c.some(x => x.value === '1' || x.value === 'true')).toBe(false);
    expect(c.find(x => x.value === 'abc-777')?.name).toBe('theId');
  });

  it('a rule with a path only matches that field', () => {
    const body = '{"user":{"id":"u-123456"},"order":{"id":"o-654321"}}';
    const c = detectCandidates([e({ method: 'POST', requestHeaders: { 'content-type': 'application/json' }, requestBody: body })], rule({ where: 'body', key: 'user.id', variable: 'userId' }));
    expect(c.find(x => x.value === 'u-123456')?.name).toBe('userId');
    expect(c.find(x => x.value === 'o-654321')?.name).not.toBe('userId');
  });

  it('a rule wins for a value that another field showed first', () => {
    const rules = rule({ where: 'header', key: 'x-api-key', variable: 'apiKey', secret: true });
    const first = e({ url: 'https://h.io/a?note=plainvalue99' });
    const second = e({ requestHeaders: { 'X-Api-Key': 'plainvalue99' } });
    const c = detectCandidates([first, second], rules).find(x => x.value === 'plainvalue99')!;
    expect(c.name).toBe('apiKey');
    expect(c.secret).toBe(true);
  });

  it('values that are already {{references}} are not proposed', () => {
    const items: CollectionItem[] = [{ id: 'a', name: 'a', request: { method: 'GET', url: { raw: 'https://h.io/x' }, header: [{ key: 'Authorization', value: 'Bearer {{token}}' }] } }];
    const c = detectCandidates(requestsToEntries(httpRequests(items)));
    expect(c.some(x => x.value.includes('{{'))).toBe(false);
    expect(variabilizeTree(items, c).envValues.some(v => v.value.includes('{{'))).toBe(false);
  });

  it('a saved request keeps its name and its disabled headers, and a URL without raw does not throw', () => {
    const items: CollectionItem[] = [
      { id: 'a', name: 'Get user 9f8e7d6c5b4a', request: { method: 'GET', url: { raw: 'https://h.io/u/9f8e7d6c5b4a' }, header: [{ key: 'X-Old', value: '9f8e7d6c5b4a', disabled: true }] } },
      { id: 'b', name: 'noraw', request: { method: 'GET', url: { host: ['h', 'io'], path: ['x'] } as never } },
    ];
    const cand = { id: 'm', value: '9f8e7d6c5b4a', name: 'uid', kind: 'custom' as const, reason: '', occurrences: [], secret: false, mode: 'env' as const, enabled: true };
    const host = { id: 'h', value: 'https://h.io', name: 'base', kind: 'host' as const, reason: '', occurrences: [], secret: false, mode: 'env' as const, enabled: true };
    const r = variabilizeTree(items, [cand, host]);
    expect(r.tree[0].name).toBe('Get user 9f8e7d6c5b4a');
    expect(r.tree[0].request?.header?.[0].value).toBe('9f8e7d6c5b4a');
    expect((r.tree[0].request!.url as { raw: string }).raw).toBe('{{base}}/u/{{uid}}');
  });

  it('keeps a specific Accept header and drops a browser default one', () => {
    expect(isBrowserHeader('Accept', '*/*')).toBe(true);
    expect(isBrowserHeader('Accept', 'text/html,application/xhtml+xml')).toBe(true);
    expect(isBrowserHeader('Accept', 'application/vnd.myapi.v2+json')).toBe(false);
  });
});
