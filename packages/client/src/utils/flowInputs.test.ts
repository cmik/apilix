// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApilixFlow } from '../types';
import { lastInputs, rememberInputs, withInputs } from './flowInputs';

beforeEach(() => localStorage.clear());
const none = new Set<string>();

describe('the values given to the inputs of a flow', () => {
  it('are kept for each flow of each workspace, but not what looks like a secret', () => {
    rememberInputs('w', 'f', { user: 'ada', apiKey: 'abc', token: '{{token}}', auth: 'Bearer {{t}}', copy: 'x s3cret-value', jwt: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', empty: '', long: 'x'.repeat(2001) }, new Set(['s3cret-value']));
    expect(lastInputs('w', 'f')).toEqual({ user: 'ada', token: '{{token}}', auth: 'Bearer {{t}}' });
    expect(lastInputs('w', 'other')).toEqual({});
    expect(lastInputs('other', 'f')).toEqual({});
    rememberInputs('w', 'f', { user: '' }, none);
    expect(lastInputs('w', 'f')).toEqual({});
  });

  it('the oldest flows are forgotten; damaged or refused storage is no problem', () => {
    for (let i = 0; i < 60; i++) rememberInputs('w', `f${i}`, { a: String(i) }, none);
    expect([lastInputs('w', 'f9'), lastInputs('w', 'f10'), lastInputs('w', 'f59')]).toEqual([{}, { a: '10' }, { a: '59' }]);
    for (const bad of ['{', '{"a":1}', '[1,["f"],["f",null],["f",{"a":1,"b":"2"}]]']) { localStorage.setItem('apilix_flow_inputs_w', bad); expect(() => lastInputs('w', 'f')).not.toThrow(); }
    expect(lastInputs('w', 'f')).toEqual({ b: '2' });
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    expect(() => rememberInputs('w', 'f', { a: '1' }, none)).not.toThrow();
    full.mockRestore();
  });

  it('take the place of the default values for one run', () => {
    const flow = { id: 'f', name: 'F', version: 1, nodes: [null, { id: 's', type: 'start', x: 0, y: 0, data: { inputs: [{ name: ' a ', value: '1' }, { name: 'b', value: '2' }, null] } }], edges: [] } as unknown as ApilixFlow;
    const run = withInputs(flow, { a: '{{x}}', b: '', __proto__: 'no' });
    expect(run.nodes[1].data.inputs).toEqual([{ name: ' a ', value: '{{x}}' }, { name: 'b', value: '2' }, null]);
    expect((flow.nodes[1].data.inputs as Array<{ value: string }>)[0].value).toBe('1');
    expect(withInputs(flow, { a: '' })).toBe(flow);
  });
});
