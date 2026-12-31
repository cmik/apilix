import { describe, it, expect } from 'vitest';
import { buildServerSchedules, scheduleProblems, readSchedules, untilLabel, everyLabel } from './schedules';
import type { Schedule, ScheduleContext } from './schedules';
import type { AppCollection } from '../types';

const collection = (extra: Record<string, unknown> = {}): AppCollection => ({
  _id: 'c1',
  info: { name: 'Shop', schema: 'x' },
  auth: { type: 'bearer', bearer: [{ key: 'token', value: 'T' }] },
  item: [
    { id: 'a', name: 'A', request: { method: 'GET', url: { raw: 'http://x/a' } } },
    { name: 'Folder', item: [{ id: 'b', name: 'B', request: { method: 'GET', url: { raw: 'http://x/b' } } }] },
  ],
  ...extra,
} as unknown as AppCollection);

const ctx = (over: Partial<ScheduleContext> = {}): ScheduleContext => ({
  collections: [collection()],
  // an environment made in the app has `_id` and no `id`
  environments: [{ _id: 'e1', name: 'Prod', values: [{ key: 'host', value: 'x', enabled: true }, { key: 'off', value: 'no', enabled: false }] }],
  globals: { g: '1' },
  collectionVariables: { c1: { v: '2' } },
  databases: [],
  schemas: [],
  schemaMode: 'warn',
  ...over,
});

const sched = (over: Partial<Schedule> = {}): Schedule => ({
  id: 's1', name: 'Health', collectionId: 'c1', every: '15m', enabled: true, webhooks: [], alertAfter: 1, onRecovery: true, ...over,
});

describe('buildServerSchedules', () => {
  it('sends every request in tree order with the collection auth applied, the enabled variables, and no cookies', () => {
    const { schedules, skipped } = buildServerSchedules([sched({ environmentId: 'e1' })], ctx());
    expect(skipped).toEqual({});
    const p = (schedules[0] as { payload: Record<string, unknown> & { collection: { item: Array<{ id: string; request: { auth?: unknown } }> } } }).payload;
    expect(p.collection.item.map(i => i.id)).toEqual(['a', 'b']);
    expect(JSON.stringify(p.collection.item[0].request.auth)).toContain('bearer');
    expect(p.environment).toEqual({ host: 'x' });
    expect(p.collectionVariables).toEqual({ v: '2' });
    expect(p.globals).toEqual({ g: '1' });
    expect(p.cookies).toEqual({});
    expect(p.schemaMode).toBe('warn');
  });

  it('runs what a run preset selects, with its options', () => {
    const c = collection({ apilix: { presets: [{ id: 'p1', name: 'Smoke', requestIds: ['b'], iterations: 3, delay: 50, maxRetries: 2, retryDelay: 10, retryBackoff: 'fixed', retryOn: 'both', budgetMaxMs: 800 }] } });
    const { schedules } = buildServerSchedules([sched({ presetId: 'p1' })], ctx({ collections: [c] }));
    const p = (schedules[0] as { payload: Record<string, unknown> & { collection: { item: Array<{ id: string }> } } }).payload;
    expect(p.collection.item.map(i => i.id)).toEqual(['b']);
    expect(p.iterations).toBe(3);
    expect(p.delay).toBe(50);
    expect(p.maxRetries).toBe(2);
    expect(p.budgets).toEqual({ maxMs: 800 });
  });

  it('leaves out, with the reason, a schedule whose collection, preset, environment or requests are gone', () => {
    const { schedules, skipped } = buildServerSchedules([
      sched({ id: 'a', collectionId: 'nope' }),
      sched({ id: 'b', presetId: 'gone' }),
      sched({ id: 'c', environmentId: 'gone' }),
      sched({ id: 'd' }),
    ], ctx({ collections: [collection(), { ...collection(), _id: 'c2', item: [] }] }));
    expect(schedules.map(s => (s as { id: string }).id)).toEqual(['d']);
    expect(skipped).toEqual({ a: 'The collection no longer exists', b: 'The run preset no longer exists', c: 'The environment no longer exists' });
    const empty = buildServerSchedules([sched({ collectionId: 'c2' })], ctx({ collections: [{ ...collection(), _id: 'c2', item: [] }] }));
    expect(empty.skipped.s1).toBe('There is no request to run');
  });

  it('passes the alert settings through', () => {
    const { schedules } = buildServerSchedules([sched({ webhooks: [{ url: 'https://h.test/x', format: 'slack' }], alertAfter: 3, onRecovery: false, repeatEvery: '6h' })], ctx());
    expect((schedules[0] as { alerts: unknown }).alerts).toEqual({ webhooks: [{ url: 'https://h.test/x', format: 'slack' }], alertAfter: 3, onRecovery: false, repeatEvery: '6h' });
  });
});

describe('scheduleProblems', () => {
  const cs = [collection()];
  it('accepts a complete schedule', () => {
    expect(scheduleProblems(sched({ webhooks: [{ url: 'https://h.test/x', format: 'generic' }], repeatEvery: '1h' }), cs)).toEqual({});
  });
  it('names each wrong field', () => {
    const p = scheduleProblems(sched({ name: ' ', collectionId: '', every: '5s', repeatEvery: 'x', alertAfter: 0, webhooks: [{ url: 'http://evil.test/x', format: 'generic' }] }), cs);
    expect(Object.keys(p).sort()).toEqual(['alertAfter', 'collectionId', 'every', 'name', 'repeatEvery', 'webhooks']);
    expect(p.webhooks).toMatch(/must be https/);
    expect(p.webhooks).not.toMatch(/evil/);
  });
});

describe('readSchedules', () => {
  it('drops what is unusable, repeated or beyond the limit, and cleans the rest', () => {
    const good = { id: 'a', name: 'A', collectionId: 'c1', every: '5m', webhooks: [{ url: 'https://h.test', format: 'sms' }, { nope: 1 }] };
    const out = readSchedules([good, good, null, { id: 'b' }, 'x', { ...good, id: 'c', enabled: false, alertAfter: 2.5 }]);
    expect(out.map(s => s.id)).toEqual(['a', 'c']);
    expect(out[0].webhooks).toEqual([{ url: 'https://h.test', format: 'generic' }]);
    expect(out[1].enabled).toBe(false);
    expect(out[1].alertAfter).toBe(1);
    expect(readSchedules('nonsense')).toEqual([]);
    expect(readSchedules(Array.from({ length: 30 }, (_, i) => ({ ...good, id: `s${i}` })))).toHaveLength(20);
  });
});

describe('labels', () => {
  it('formats the time left and the interval', () => {
    expect(untilLabel(null, 0)).toBe('—');
    expect(untilLabel(0, 1000)).toBe('now');
    expect(untilLabel(45_000, 0)).toBe('in 45s');
    expect(untilLabel(4 * 60_000, 0)).toBe('in 4m');
    expect(untilLabel(125 * 60_000, 0)).toBe('in 2h 5m');
    expect(untilLabel(3 * 86400_000, 0)).toBe('in 3d');
    expect([10_000, 900_000, 7_200_000, 86_400_000, 90_000].map(everyLabel)).toEqual(['10s', '15m', '2h', '1d', '90s']);
  });
});

describe('a schedule that runs a flow', () => {
  const flow = (start: Record<string, unknown> = {}) => ({ id: 'f', name: 'F', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: { inputs: [{ name: 'who', value: 'ada' }], ...start } }, { id: 'n', type: 'request', x: 0, y: 0, data: { collectionId: 'c1', requestId: 'b', name: 'B' } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'n' }] }) as never;
  const s = (over: Partial<Schedule> = {}) => sched({ collectionId: '', flowId: 'f', ...over });
  const payload = (one: Schedule, c: Partial<ScheduleContext>) => (buildServerSchedules([one], ctx(c)).schedules[0] as { payload: Record<string, unknown> }).payload;
  const why = (one: Schedule, c: Partial<ScheduleContext>) => buildServerSchedules([one], ctx(c)).skipped.s1;

  it('reads the variables in the values of its inputs, as a run from the editor does', () => {
    const own = flow({ inputs: [{ name: 'who', value: 'ada' }, { name: 'pw', value: '' }] });
    const p = payload(s({ inputs: { who: 'bob', pw: '{{secret}}' } }), { flows: [own] });
    expect(p.inputs).toEqual({ who: 'bob' });
    expect((p.flow as { nodes: Array<{ data: { inputs: unknown } }> }).nodes[0].data.inputs).toEqual([{ name: 'who', value: 'ada' }, { name: 'pw', value: '{{secret}}' }]);
    expect((own as unknown as { nodes: Array<{ data: object }> }).nodes[0].data).toEqual({ inputs: [{ name: 'who', value: 'ada' }, { name: 'pw', value: '' }] });
  });

  it('a flow that calls the AI runs when the schedule allows it', () => {
    const asks = (data: object) => ({ id: 'f', name: 'F', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }, { id: 'i', type: 'ai', x: 0, y: 0, label: 'Sort', data: { name: 'k', prompt: 'x', ...data } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'i' }] }) as never;
    const caller = { id: 'g', name: 'G', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }, { id: 'x', type: 'flow', x: 0, y: 0, data: { flowId: 'f', name: 'F', inputs: [] } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'x' }] } as never;
    expect(why(s(), { flows: [asks({})] })).toContain('"Sort" calls the AI: allow it in the schedule');
    expect(why(s({ flowId: 'g' }), { flows: [asks({}), caller] })).toContain('"Sort" calls the AI');
    expect(why(s(), { flows: [asks({ mode: 'saved', saved: 'bug' })] })).toBeUndefined();
    const built = (one: Schedule, f: never) => buildServerSchedules([one], ctx({ flows: [f] })).schedules[0] as { allowAi?: boolean };
    expect([built(s({ allowAi: true }), asks({})).allowAi, 'allowAi' in built(s(), flow())]).toEqual([true, false]);
    // kept, for a flow only, and only a real yes
    expect(readSchedules([s({ allowAi: true }), { ...s(), id: 'b', allowAi: 'yes' }, { ...sched({}), id: 'c', allowAi: true }]).map(x => x.allowAi)).toEqual([true, undefined, undefined]);
  });

  it('sends the flow with its environment, or the one of the schedule, and never the cookies', () => {
    const p = payload(s({ inputs: { who: 'bob' } }), { flows: [flow({ environmentId: 'e1' })] });
    expect(p).toMatchObject({ environment: { host: 'x' }, inputs: { who: 'bob' }, cookies: {}, collectionVariables: { c1: { v: '2' } } });
    expect(payload(s(), { flows: [flow()] }).environment).toEqual({});
    // the one of the Start block is gone, but the schedule has its own
    expect(why(s(), { flows: [flow({ environmentId: 'gone' })] })).toMatch(/environment that no longer exists/);
    expect(payload(s({ environmentId: 'e1' }), { flows: [flow({ environmentId: 'gone' })] }).environment).toEqual({ host: 'x' });
  });

  it('says why it cannot run', () => {
    expect(why(s(), {})).toBe('The flow no longer exists');
    expect(why(s(), { flows: [flow()], collections: [] })).toMatch(/request that no longer exists/);
    expect(why(s({ environmentId: 'gone' }), { flows: [flow()] })).toBe('The environment no longer exists');
    expect(why(s({ inputs: { old: '1' } }), { flows: [flow()] })).toMatch(/no input "old"/);
  });

  it('is read back from what was stored', () => {
    expect(readSchedules([s({ inputs: { who: 'x', bad: 3 as never } })])[0]).toMatchObject({ flowId: 'f', inputs: { who: 'x' } });
    expect(scheduleProblems(s(), [], [flow()])).toEqual({});
    expect(scheduleProblems(s({ flowId: '' }), [], [flow()])).toEqual({ flowId: 'Choose a flow' });
  });
});
