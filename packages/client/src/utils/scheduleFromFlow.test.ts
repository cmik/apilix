import { describe, expect, it } from 'vitest';
import type { ApilixFlow } from '../types';
import { flowScheduleReason, scheduleFromFlow } from './scheduleFromFlow';
import type { Schedule } from './schedules';

const flowOf = (start: object, extra: object[] = [], name = 'Checkout') => ({ id: 'f', name, version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: start }, ...extra], edges: extra.map((n, i) => ({ id: `e${i}`, from: 's', out: 'next', to: (n as { id: string }).id })) }) as unknown as ApilixFlow;
const request = { id: 'r', type: 'request', x: 0, y: 0, data: { collectionId: 'c', requestId: 'a' } };
const collection = { _id: 'c', info: { name: 'Shop' }, item: [{ id: 'a', name: 'A', request: { method: 'GET', url: { raw: 'http://x' } } }] };
const sources = (more: object = {}) => ({ collections: [collection], environments: [{ _id: 'dev', name: 'Dev', values: [] }, { _id: 'prod', name: 'Prod', values: [] }], flows: [], activeEnvironmentId: 'dev', cookieJar: {}, ...more }) as never;
const named = (...names: string[]) => names.map((name, i) => ({ id: String(i), name, flowId: 'f' }) as Schedule);

describe('scheduleFromFlow', () => {
  it('uses the environment that is open, unless the Start block has one', () => {
    expect(scheduleFromFlow(flowOf({}), sources(), []).environmentId).toBe('dev');
    expect(scheduleFromFlow(flowOf({ environmentId: 'prod' }), sources(), []).environmentId).toBeUndefined();
    expect(scheduleFromFlow(flowOf({}), sources({ activeEnvironmentId: 'gone' }), []).environmentId).toBeUndefined();
  });

  it('takes the last values, and leaves those of the Start block to it', () => {
    const flow = flowOf({ inputs: [{ name: 'user', value: 'ada' }, { name: 'shop', value: '1' }, { name: 'lang', value: 'fr' }] });
    const draft = scheduleFromFlow(flow, sources(), [], { user: 'bob', shop: '1', gone: 'x' });
    expect(draft.inputs).toEqual({ user: 'bob' });
    expect(draft.notes).toEqual([]);
  });

  it('says which inputs have no value, secret ones apart', () => {
    const notes = scheduleFromFlow(flowOf({ inputs: [{ name: 'user', value: '' }, { name: 'password', value: '' }] }), sources(), []).notes;
    expect(notes.map(n => n.input)).toEqual(['user', 'password']);
    expect(notes[1].text).toContain('may be a secret');
    // the default may not be what was typed for the last run
    const about = (name: string, value: string, dropped: string[] = []) => scheduleFromFlow(flowOf({ inputs: [{ name, value }] }), sources(), [], {}, false, dropped).notes;
    expect(about('auth', 'Bearer demo', ['auth'])[0].text).toContain('empty, the value of the Start block is used');
    expect(about('password', 'changeme')).toEqual([]); // the last run used it too
  });

  it('says what the schedule will not have: data file, cookies, scripts that wait', () => {
    const text = (s: never, data = false) => scheduleFromFlow(flowOf({}, [request]), s, [], {}, data).notes.map(n => n.text).join('\n');
    expect(text(sources())).toBe('');
    expect(text(sources(), true)).toContain('data file');
    expect(text(sources({ cookieJar: { x: [{ name: 'a', value: 'b' }] } }))).toContain('cookies');
    expect(text(sources({ cookieJar: { x: [{ name: 'a', value: 'b', expires: '2001-01-01' }] } }))).toBe('');
    expect(text(sources({ collections: [{ ...collection, apilixPendingEvent: [{ listen: 'test', script: { type: '', exec: ['x()'] } }] }] }))).toContain('wait for your review');
  });

  it('gives a name no other schedule has, 80 characters at most', () => {
    expect(scheduleFromFlow(flowOf({}), sources(), named('Checkout', 'Checkout 2')).name).toBe('Checkout 3');
    const long = 'x'.repeat(200);
    expect(scheduleFromFlow(flowOf({}, [], long), sources(), named('x'.repeat(80))).name).toBe(`${'x'.repeat(78)} 2`);
  });
});

describe('flowScheduleReason', () => {
  it('refuses a flow with an error, and one schedule too many', () => {
    expect(flowScheduleReason(flowOf({}, [request]), sources(), [])).toBeNull();
    expect(flowScheduleReason(flowOf({}, [request]), sources({ collections: [] }), [])).toContain('Correct the flow first');
    expect(flowScheduleReason(flowOf({}), sources(), named(...Array.from({ length: 20 }, (_, i) => `s${i}`)))).toContain('at most 20');
  });
});
