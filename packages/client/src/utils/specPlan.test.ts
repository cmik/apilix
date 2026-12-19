import { describe, it, expect } from 'vitest';
import type { AppCollection, CollectionItem } from '../types';
import { applySpecUpdate, planSpecUpdate, splitUrl } from './specPlan';
import { applyOpenApiHostReplacements, assignFreshIds, parseOpenApiSpec } from './openApiUtils';

const SOURCE = { hostReplacements: [{ from: 'https://api.example.com', to: '{{baseUrl}}' }] };

interface Opts { limit?: string; offset?: boolean; headers?: Array<[string, string]>; body?: object; summary?: string; getPet?: boolean }
function spec(o: Opts = {}): string {
  const limit = o.limit ?? '10';
  return JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'Pets', version: '1' },
    servers: [{ url: 'https://api.example.com' }],
    paths: {
      '/pets': {
        get: {
          summary: o.summary ?? 'List pets', tags: ['pets'],
          parameters: [
            { name: 'limit', in: 'query', schema: { type: 'integer' }, example: limit },
            ...(o.offset ? [{ name: 'offset', in: 'query', schema: { type: 'integer' }, example: '0' }] : []),
            ...(o.headers ?? [['X-Req', 'a']]).map(([k, v]) => ({ name: k, in: 'header', schema: { type: 'string' }, example: v })),
          ],
          responses: { '200': { description: 'ok' } },
        },
        post: { summary: 'Add pet', tags: ['pets'], requestBody: { content: { 'application/json': { example: o.body ?? { name: 'x' } } } }, responses: { '200': { description: 'ok' } } },
      },
      ...(o.getPet === false ? {} : { '/pets/{id}': { get: { summary: 'Get pet', tags: ['pets'], responses: { '200': { description: 'ok' } } } } }),
    },
  });
}

/** What the import gives for `text` with the dialog's address rewrite, then what a user does to it afterwards. */
function importAndEdit(text: string): AppCollection {
  const parsed = parseOpenApiSpec(text);
  const items = assignFreshIds(applyOpenApiHostReplacements(parsed.items, SOURCE.hostReplacements));
  const col = { _id: 'c1', info: { name: 'Pets', schema: '' }, item: items } as unknown as AppCollection;
  const all = (items[0] as CollectionItem).item!;
  const list = all.find(i => i.name === 'List pets')!;
  list.request!.url = { raw: '{{baseUrl}}/pets?limit={{limit}}', query: [{ key: 'limit', value: '{{limit}}' }] };
  list.event = [{ listen: 'test', script: { type: 'text/javascript', exec: ['apx.test("ok", () => {});'] } }];
  (list as CollectionItem).apilix = { assertions: [{ type: 'status', op: 'eq', value: '200' }] };
  all.find(i => i.name === 'Get pet')!.request!.url = { raw: '{{baseUrl}}/pets/{{petId}}' };
  return col;
}
const find = (col: AppCollection, name: string): CollectionItem => (col.item[0].item as CollectionItem[]).find(i => i.name === name)!;
const urlOf = (i: CollectionItem) => (typeof i.request!.url === 'string' ? i.request!.url : i.request!.url.raw);

const V1 = spec();
const V2 = spec({ limit: '20', offset: true, headers: [['X-Trace', 't']], body: { name: 'x', age: 1 }, summary: 'List all pets', getPet: false });

describe('splitUrl', () => {
  it('splits at the first question mark outside a variable', () => {
    expect(splitUrl('{{base}}/a?x=1&y={{v}}').params.map(p => p.text)).toEqual(['x=1', 'y={{v}}']);
    expect(splitUrl('{{a?b}}/p').params).toEqual([]);
    expect(splitUrl('/p?flag').params[0]).toMatchObject({ key: 'flag', value: '' });
  });
});

describe('planSpecUpdate', () => {
  const col = importAndEdit(V1);
  const plan = planSpecUpdate(col, V1, V2, SOURCE);
  const byName = (n: string) => plan.requests.find(r => r.name === n)!;

  it('finds the requests the specification changed, including one whose address was turned into variables', () => {
    expect(plan.requests.map(r => r.name).sort()).toEqual(['Add pet', 'List pets']);
    expect(plan.removed.map(r => r.name)).toEqual(['Get pet']);
  });

  it('updates what the user did not touch and flags what both changed as a conflict', () => {
    const labels = Object.fromEntries(byName('List pets').changes.map(c => [c.label, c.kind]));
    expect(labels).toEqual({
      'Query parameter limit': 'conflict',
      'Query parameter offset (new)': 'auto',
      'Header X-Req (removed)': 'auto',
      'Header X-Trace (new)': 'auto',
      Name: 'auto',
    });
    const limit = byName('List pets').changes.find(c => c.label === 'Query parameter limit')!;
    expect(limit.mine).toBe('limit={{limit}}');
    expect(limit.theirs).toBe('limit=20');
    expect(byName('Add pet').changes.map(c => `${c.label}:${c.kind}`)).toEqual(['Body:auto']);
  });

  it('plans nothing when the specification did not change', () => {
    expect(planSpecUpdate(col, V1, V1, SOURCE)).toEqual({ requests: [], removed: [] });
  });
});

describe('applySpecUpdate', () => {
  const autoIds = (col: AppCollection, v2: string) => {
    const plan = planSpecUpdate(col, V1, v2, SOURCE);
    return { plan, auto: new Set(plan.requests.flatMap(r => r.changes.filter(c => c.kind === 'auto').map(c => c.id))) };
  };

  it('applies the automatic changes, keeps the user\'s values, scripts and assertions, and does not change the input', () => {
    const col = importAndEdit(V1);
    const before = JSON.stringify(col);
    const { plan, auto } = autoIds(col, V2);
    const { collection, changed, removed } = applySpecUpdate(col, plan, auto, new Set());
    expect(JSON.stringify(col)).toBe(before);
    expect(removed).toBe(0);
    expect(changed).toBeGreaterThanOrEqual(5);

    const list = find(collection, 'List all pets');
    expect(urlOf(list)).toBe('{{baseUrl}}/pets?limit={{limit}}&offset=0'); // the user's limit stays, offset arrives
    expect((list.request!.url as { query: Array<{ key: string; value: string }> }).query.map(q => `${q.key}=${q.value}`)).toEqual(['limit={{limit}}', 'offset=0']);
    expect(list.request!.header!.map(h => h.key)).toEqual(['X-Trace']);
    expect(list.event).toEqual(find(col, 'List pets').event); // scripts untouched
    expect(list.apilix).toEqual(find(col, 'List pets').apilix); // assertions untouched
    expect(find(collection, 'Add pet').request!.body!.raw).toContain('"age": 1');
    expect(find(collection, 'Get pet')).toBeDefined(); // a removed operation does not remove the request by itself
  });

  it('takes the specification\'s value for a conflict only when asked', () => {
    const col = importAndEdit(V1);
    const { plan, auto } = autoIds(col, V2);
    const limitId = plan.requests.find(r => r.name === 'List pets')!.changes.find(c => c.label === 'Query parameter limit')!.id;
    const { collection } = applySpecUpdate(col, plan, new Set([...auto, limitId]), new Set());
    expect(urlOf(find(collection, 'List all pets'))).toBe('{{baseUrl}}/pets?limit=20&offset=0');
  });

  it('removes only the requests chosen for removal', () => {
    const col = importAndEdit(V1);
    const { plan } = autoIds(col, V2);
    const id = plan.removed[0].requestId;
    const { collection, removed } = applySpecUpdate(col, plan, new Set(), new Set([id]));
    expect(removed).toBe(1);
    expect(collection.item[0].item!.map(i => i.name)).toEqual(['List pets', 'Add pet']);
  });

  it('leaves a request the user changed alone when the specification changed something else', () => {
    const col = importAndEdit(V1);
    const edited = find(col, 'Add pet');
    edited.request!.body = { mode: 'raw', raw: '{"name":"{{petName}}"}' };
    const plan = planSpecUpdate(col, V1, V2, SOURCE);
    const body = plan.requests.find(r => r.name === 'Add pet')!.changes.find(c => c.label === 'Body')!;
    expect(body.kind).toBe('conflict');
    expect(body.mine).toContain('{{petName}}');
  });

  it('keeps the parameters the user switched off, and does not switch one back on', () => {
    const col = importAndEdit(V1);
    const list = find(col, 'List pets');
    list.request!.url = {
      raw: '{{baseUrl}}/pets?limit=10',
      query: [{ key: 'limit', value: '10' }, { key: 'offset', value: '5', disabled: true, description: 'later' }, { key: 'debug', value: '1', disabled: true }],
    };
    const plan = planSpecUpdate(col, V1, V2, SOURCE);
    const labels = plan.requests.find(r => r.name === 'List pets')!.changes.map(c => c.label);
    expect(labels).not.toContain('Query parameter offset (new)'); // the user has it, switched off
    const all = new Set(plan.requests.flatMap(r => r.changes.map(c => c.id)));
    const { collection } = applySpecUpdate(col, plan, all, new Set());
    const url = find(collection, 'List all pets').request!.url as { raw: string; query: Array<{ key: string; value: string; disabled?: boolean; description?: string }> };
    expect(url.raw).toBe('{{baseUrl}}/pets?limit=20');
    expect(url.query).toEqual([{ key: 'limit', value: '20' }, { key: 'offset', value: '5', disabled: true, description: 'later' }, { key: 'debug', value: '1', disabled: true }]);
  });

  it('removes or changes only the header that matched, not another one with the same name', () => {
    const col = importAndEdit(V1);
    const list = find(col, 'List pets');
    list.request!.header = [{ key: 'X-Req', value: 'a' }, { key: 'x-req', value: 'mine' }];
    const plan = planSpecUpdate(col, V1, V2, SOURCE);
    const removal = plan.requests.find(r => r.name === 'List pets')!.changes.find(c => c.label === 'Header X-Req (removed)')!;
    const { collection } = applySpecUpdate(col, plan, new Set([removal.id]), new Set());
    expect(find(collection, 'List pets').request!.header).toEqual([{ key: 'x-req', value: 'mine' }]);
  });
});
