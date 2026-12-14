import { describe, it, expect } from 'vitest';
import { detectCandidates, applyVariables, sanitizeVarName, opaqueShape } from './captureVariables';
import { entryToCollectionItem } from './captureConvert';
import type { CaptureEntry } from '../types';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop';
let t = 0;
function entry(over: Partial<CaptureEntry>): CaptureEntry {
  t += 1;
  return { id: `e${t}`, timestamp: t, method: 'GET', url: 'https://api.shop.com/x', requestHeaders: {}, state: 'complete', selected: true, status: 200, ...over };
}

function session() {
  const login = entry({
    method: 'POST', url: 'https://api.shop.com/login', requestHeaders: { 'content-type': 'application/json' },
    requestBody: JSON.stringify({ user: 'bob', password: 'hunter2hunter2' }),
    responseBody: JSON.stringify({ access_token: JWT, user: { id: 'u-1' } }),
  });
  const list = entry({
    url: 'https://api.shop.com/orders?page=1&api_key=KEY123456', requestHeaders: { Authorization: `Bearer ${JWT}`, 'user-agent': 'x', accept: '*/*' },
    responseBody: JSON.stringify({ orders: [{ id: '8c3f0a52-1b2d-4e5f-9a6b-7c8d9e0f1a2b' }] }),
  });
  const one = entry({
    url: 'https://api.shop.com/orders/8c3f0a52-1b2d-4e5f-9a6b-7c8d9e0f1a2b', requestHeaders: { Authorization: `Bearer ${JWT}` },
  });
  return [login, list, one];
}

describe('detectCandidates', () => {
  it('proposes the host, the token, the api key, the password and the uuid', () => {
    const c = detectCandidates(session());
    const byValue = (v: string) => c.find(x => x.value === v);
    expect(byValue('https://api.shop.com')?.kind).toBe('host');
    expect(byValue(JWT)?.secret).toBe(true);
    expect(byValue(JWT)?.occurrences.length).toBe(2);
    expect(byValue('KEY123456')?.name).toBe('apiKey');
    expect(byValue('hunter2hunter2')?.secret).toBe(true);
    expect(byValue('8c3f0a52-1b2d-4e5f-9a6b-7c8d9e0f1a2b')?.kind).toBe('id');
  });

  it('ignores noise headers and short or plain values', () => {
    const c = detectCandidates(session());
    expect(c.some(x => x.value === 'x' || x.value === '*/*' || x.value === '1')).toBe(false);
  });

  it('proposes capturing a value an earlier response returned', () => {
    const entries = session();
    const c = detectCandidates(entries);
    const token = c.find(x => x.value === JWT)!;
    expect(token.mode).toBe('capture');
    expect(token.source).toEqual({ entryId: entries[0].id, path: ['access_token'] });
    const uuid = c.find(x => x.kind === 'id')!;
    expect(uuid.source?.entryId).toBe(entries[1].id);
  });

  it('keeps a value typed once as an environment value (no earlier response has it)', () => {
    const c = detectCandidates(session());
    expect(c.find(x => x.value === 'KEY123456')?.mode).toBe('secret');
    expect(c.find(x => x.value === 'KEY123456')?.source).toBeUndefined();
  });

  it('flags a value repeated by several requests', () => {
    const a = entry({ url: 'https://h.io/a?tenant=acme-prod-01' });
    const b = entry({ url: 'https://h.io/b?tenant=acme-prod-01' });
    const c = detectCandidates([a, b]);
    expect(c.find(x => x.value === 'acme-prod-01')?.kind).toBe('param');
  });

  it('names are valid and unique, and bounded work on a hostile body', () => {
    const big = JSON.stringify(Array.from({ length: 20000 }, (_, i) => ({ token: `tok-${i}-abcdef` })));
    const c = detectCandidates([entry({ method: 'POST', requestHeaders: { 'content-type': 'application/json' }, requestBody: big })]);
    expect(c.length).toBeLessThanOrEqual(60);
    const names = c.map(x => x.name.toLowerCase());
    expect(new Set(names).size).toBe(names.length);
    expect(c.every(x => /^[A-Za-z_][A-Za-z0-9_]*$/.test(x.name))).toBe(true);
  });

  it('a __proto__ key has no effect', () => {
    const c = detectCandidates([entry({ method: 'POST', requestBody: '{"__proto__":{"token":"abcdef123456"}}', requestHeaders: { 'content-type': 'application/json' } })]);
    expect(({} as Record<string, unknown>).token).toBeUndefined();
    expect(Array.isArray(c)).toBe(true);
  });
});

describe('applyVariables', () => {
  it('rewrites url, headers, body and host; fills the environment; adds the capture script', () => {
    const entries = session();
    const items = entries.map(e => entryToCollectionItem(e, e.id));
    const cands = detectCandidates(entries);
    const out = applyVariables(entries, items, cands);

    expect(out.captured).toContain('token');
    const login = out.items[0];
    expect(login.request?.url).toMatchObject({ raw: '{{shopUrl}}/login' });
    const script = (login.event?.[0].script.exec as string[]).join('\n');
    expect(script).toContain('apx.environment.set("token"');
    expect(script).toContain('apx.response.json()?.access_token');

    const list = out.items[1];
    const auth = list.request?.header?.find(h => h.key === 'Authorization');
    expect(auth?.value).toBe('Bearer {{token}}');
    expect(JSON.stringify(list.request?.url)).toContain('api_key={{apiKey}}');
    expect(JSON.stringify(list.request?.url)).not.toContain('KEY123456');

    expect(out.envValues.find(v => v.key === 'apiKey')).toMatchObject({ value: 'KEY123456', secret: true });
    expect(out.envValues.some(v => v.key === 'token')).toBe(false);
  });

  it('does not offer a capture when the value was already used before the response returned it', () => {
    const a = entry({ url: 'https://h.io/a?code=zzzzzz-123456' });
    const b = entry({ method: 'POST', url: 'https://h.io/b', responseBody: JSON.stringify({ code: 'zzzzzz-123456' }) });
    const c = entry({ url: 'https://h.io/c?code=zzzzzz-123456' });
    const cand = detectCandidates([a, b, c]).find(x => x.value === 'zzzzzz-123456')!;
    expect(cand.source).toBeUndefined();
    expect(cand.mode).not.toBe('capture');
  });

  it('a capture only rewrites the requests after its source', () => {
    const a = entry({ url: 'https://h.io/a?code=zzzzzz-123456' });
    const b = entry({ method: 'POST', url: 'https://h.io/b', responseBody: JSON.stringify({ code: 'zzzzzz-123456' }) });
    const c = entry({ url: 'https://h.io/c?code=zzzzzz-123456' });
    const entries = [a, b, c];
    const forced = { id: 'x', value: 'zzzzzz-123456', name: 'code', kind: 'custom' as const, reason: '', occurrences: [], secret: false, mode: 'capture' as const, enabled: true, source: { entryId: b.id, path: ['code'] } };
    const out = applyVariables(entries, entries.map(e => entryToCollectionItem(e, e.id)), [forced]);
    expect(JSON.stringify(out.items[0].request?.url)).toContain('zzzzzz-123456');
    expect(JSON.stringify(out.items[2].request?.url)).toContain('{{code}}');
  });

  it('skips candidates the user turned off and honours a renamed variable', () => {
    const entries = session();
    const items = entries.map(e => entryToCollectionItem(e, e.id));
    const cands = detectCandidates(entries).map(c => (c.value === JWT ? { ...c, enabled: false } : c.value === 'KEY123456' ? { ...c, name: 'shopKey' } : c));
    const out = applyVariables(entries, items, cands);
    expect(out.captured).not.toContain('token');
    expect(out.items[1].request?.header?.find(h => h.key === 'Authorization')?.value).toContain(JWT);
    expect(out.envValues.some(v => v.key === 'shopKey')).toBe(true);
  });

  it('replaces the URL-encoded and JSON-escaped forms of a value', () => {
    const e = entry({ method: 'POST', url: 'https://h.io/p?s=a%2Fb%3Dsecretvalue', requestHeaders: { 'content-type': 'application/json' }, requestBody: '{"k":"a/b=secretvalue"}' });
    const item = entryToCollectionItem(e, e.id);
    const out = applyVariables([e], [item], [{ id: 'x', value: 'a/b=secretvalue', name: 'v', kind: 'custom', reason: '', occurrences: [], secret: false, mode: 'env', enabled: true }]);
    expect(JSON.stringify(out.items[0].request)).not.toContain('secretvalue');
    expect(out.items[0].request?.body?.raw).toBe('{"k":"{{v}}"}');
  });
});

describe('helpers', () => {
  it('sanitizeVarName', () => {
    expect(sanitizeVarName('api key')).toBe('apiKey');
    expect(sanitizeVarName('9lives')).toBe('v9lives');
    expect(sanitizeVarName('***')).toBe('value');
  });
  it('opaqueShape', () => {
    expect(opaqueShape(JWT)).toBe('jwt');
    expect(opaqueShape('hello world')).toBeNull();
    expect(opaqueShape('8c3f0a52-1b2d-4e5f-9a6b-7c8d9e0f1a2b')).toBe('uuid');
  });
});

describe('review fixes', () => {
  const cand = (over: object) => ({ id: 'x', value: 'v', name: 'v', kind: 'custom' as const, reason: '', occurrences: [], secret: false, mode: 'env' as const, enabled: true, ...over });

  it('rewrites the request name too', () => {
    const e = entry({ url: 'https://h.io/data?api_key=sk_live_abc123' });
    const out = applyVariables([e], [entryToCollectionItem(e, e.id)], [cand({ value: 'sk_live_abc123', name: 'apiKey' })]);
    expect(out.items[0].name).toBe('GET /data?api_key={{apiKey}}');
  });

  it('replaces in one pass: never inside a reference it just wrote', () => {
    const e = entry({ url: 'https://h.io/p?a=user12345&b=user' });
    const out = applyVariables([e], [entryToCollectionItem(e, e.id)], [cand({ value: 'user12345', name: 'userId' }), cand({ id: 'y', value: 'user', name: 'u' })]);
    expect(JSON.stringify(out.items[0].request?.url)).toContain('a={{userId}}&b={{u}}');
    expect(JSON.stringify(out.items[0].request?.url)).not.toContain('{{{{');
  });

  it('leaves existing {{references}} alone', () => {
    const e = entry({ url: 'https://h.io/p?a={{user}}&b=user' });
    const out = applyVariables([e], [entryToCollectionItem(e, e.id)], [cand({ value: 'user', name: 'u' })]);
    expect(out.items[0].request?.url && (out.items[0].request.url as { raw: string }).raw).toBe('https://h.io/p?a={{user}}&b={{u}}');
  });

  it('keeps one variable per name and falls back to an environment value when the source is not imported', () => {
    const e = entry({ url: 'https://h.io/p?a=tokenvalue1&b=tokenvalue2' });
    const out = applyVariables([e], [entryToCollectionItem(e, e.id)], [
      cand({ value: 'tokenvalue1', name: 'token', mode: 'capture', source: { entryId: 'elsewhere', path: ['t'] } }),
      cand({ id: 'z', value: 'tokenvalue2', name: 'Token' }),
    ]);
    expect(out.captured).toEqual([]);
    expect(out.envValues).toEqual([{ key: 'token', value: 'tokenvalue1', secret: false }]);
    expect(out.items[0].event).toBeUndefined();
  });

  it('names a host under a two-part suffix after the site', () => {
    const e = entry({ url: 'https://api.shop.co.uk/x' });
    expect(detectCandidates([e]).find(c => c.kind === 'host')?.name).toBe('shopUrl');
  });
});
