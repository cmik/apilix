// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApilixFlow, AppState } from '../types';
import { deleteWorkspace } from './storageDriver';
import { droppedInputs, forgetInputs, isSecretInput, knownSecrets, lastInputs, rememberInputs, secretInputNames, secretInputValues, withInputs } from './flowInputs';

beforeEach(() => localStorage.clear());
const none = new Set<string>();

describe('the values given to the inputs of a flow', () => {
  it('are kept for each flow of each workspace, but not what looks like a secret', () => {
    rememberInputs('w', 'f', { user: 'ada', apiKey: 'abc', token: '{{token}}', auth: 'Bearer {{t}}', copy: 'x s3cret-value', jwt: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', empty: '', header: 'Bearer eyJhbGciOiJI.x.y', basic: 'Basic YWRhOmxvdmU=', base: 'https://admin:hunter2@host/', raw: 'eyJhbGciOiJIUzI1NiJ9.e30.abc', key: 'ghp_0123456789abcdef', hex: 'd41d8cd98f00b204e9800998ecf8427e', id: '6f1c1a52-8a0e-4c1c-9b7e-0a5f0c1d2e3f', url: 'https://shop.test/a?page=2', long: 'x'.repeat(2001) }, new Set(['s3cret-value']));
    expect(lastInputs('w', 'f')).toEqual({ user: 'ada', token: '{{token}}', auth: 'Bearer {{t}}', id: '6f1c1a52-8a0e-4c1c-9b7e-0a5f0c1d2e3f', url: 'https://shop.test/a?page=2' });
    expect(droppedInputs('w', 'f')).toEqual(['apiKey', 'copy', 'jwt', 'header', 'basic', 'base', 'raw', 'key', 'hex', 'long']);
    expect(localStorage.getItem('apilix_flow_inputs_w')).not.toMatch(/s3cret|hunter2/);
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

  it('go away with their flow and with their workspace', async () => {
    rememberInputs('w', 'f', { a: '1' }, none);
    rememberInputs('w', 'g', { a: '2' }, none);
    forgetInputs('w', 'f');
    expect([lastInputs('w', 'f'), lastInputs('w', 'g')]).toEqual([{}, { a: '2' }]);
    await deleteWorkspace('w');
    expect(lastInputs('w', 'g')).toEqual({});
  });

  it('the secrets of a run: the inputs of the flows it runs, the variables of its collections', () => {
    const node = (id: string, type: string, data: object) => ({ id, type, x: 0, y: 0, data });
    const inner = { id: 'in', name: 'In', version: 1, nodes: [node('s', 'start', { inputs: [{ name: 'password', value: '' }] })], edges: [] };
    const flow = { id: 'f', name: 'F', version: 1, nodes: [node('s', 'start', { inputs: [{ name: 'apiKey', value: 'typed-one' }, { name: 'token', value: '{{t}}' }, { name: 'user', value: 'ada-l' }] }), node('i', 'flow', { flowId: 'in' }), node('r', 'request', { collectionId: 'c', requestId: 'r' })], edges: [] } as unknown as ApilixFlow;
    expect(secretInputNames(flow, [flow, inner as unknown as ApilixFlow])).toEqual(['apiKey', 'token', 'password']);
    expect(secretInputValues(flow, [], {})).toEqual(['typed-one']);
    const more = { ...flow, nodes: [node('s', 'start', { inputs: [{ name: 'password', value: 'p@ss "{{suffix}}' }, { name: 'token', value: 'left-{{later}}' }, { name: 'zipCode', value: '75001' }] }), node('i', 'flow', { flowId: 'in', inputs: [{ name: 'password', value: 'given-one' }] })] } as unknown as ApilixFlow;
    const deep = { ...inner, nodes: [node('s', 'start', { inputs: [{ name: 'password', value: 'by-default' }] })] } as unknown as ApilixFlow;
    const hidden = secretInputValues(more, [more, deep], { suffix: 'x y' });
    for (const v of ['p@ss "x y', 'p@ss \\"x y', 'p%40ss+%22x+y', 'p%40ss%20%22x%20y', 'left-', 'given-one', 'by-default']) expect(hidden).toContain(v);
    expect(hidden).not.toContain('75001');
    expect(['postal_code', 'countryCode', 'primaryKey', 'status-code', 'password', 'apiKey', 'code', 'pin', 'secret_key'].map(isSecretInput)).toEqual([false, false, false, false, true, true, true, true, true]);
    const state = { flows: [flow], environments: [{ _id: 'e', name: 'E', values: [{ key: 'k', value: 'disabled-one', secret: true, enabled: false }] }], globalVariables: {}, globalVariableMeta: {}, collections: [{ _id: 'c', item: [], variable: [{ key: 'client', value: 's3cret', type: 'secret' }, { key: 'plain', value: 'open' }] }], collectionVariables: { c: { client: 'n3wer' } } } as unknown as AppState;
    expect([...knownSecrets(state)].sort()).toEqual(['disabled-one', 'n3wer', 's3cret']);
    rememberInputs('w', 'f', { password: 'hopper-1906', confirm: 'hopper-1906', login: 'ada:hopper-1906', user: 'ada' }, none);
    expect(lastInputs('w', 'f')).toEqual({ user: 'ada' });
  });

  it('take the place of the default values for one run', () => {
    const flow = { id: 'f', name: 'F', version: 1, nodes: [null, { id: 's', type: 'start', x: 0, y: 0, data: { inputs: [{ name: ' a ', value: '1' }, { name: 'b', value: '2' }, null] } }], edges: [] } as unknown as ApilixFlow;
    const run = withInputs(flow, { a: '{{x}}', b: '', __proto__: 'no' });
    expect(run.nodes[1].data.inputs).toEqual([{ name: ' a ', value: '{{x}}' }, { name: 'b', value: '2' }, null]);
    expect((flow.nodes[1].data.inputs as Array<{ value: string }>)[0].value).toBe('1');
    expect(withInputs(flow, { a: '' })).toBe(flow);
  });
});
