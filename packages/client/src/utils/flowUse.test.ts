import { describe, it, expect } from 'vitest';
import type { ApilixFlow, AppCollection } from '../types';
import { buildFlowPayload } from './flowPayload';
import { flowOutputs } from './flowOutputs';
import { flowsLosing, flowsUsing, searchFlows, withCallers } from './flowUse';

const col = (id: string): AppCollection => ({ _id: id, info: { name: id, schema: '' }, item: [{ id: 'dir', name: 'Dir', item: [{ id: 'r1', name: 'Login', request: { method: 'GET' } }] }, { id: 'r2', name: 'Items', request: { method: 'GET' } }] }) as unknown as AppCollection;
const flow = (id: string, name: string, ...uses: Array<[string, string]>): ApilixFlow => ({ id, name, version: 1, edges: [], nodes: [null as never, ...uses.map(([collectionId, requestId], i) => ({ id: `n${i}`, type: 'request' as const, x: 0, y: 0, data: { collectionId, requestId, name: 'Old name' } }))] });
const flows = [flow('1', 'Checkout', ['a', 'r1'], ['a', 'r2']), flow('2', 'Sign in', ['b', 'r1']), flow('3', 'Empty')];
const ids = (list: ApilixFlow[]) => list.map(f => f.id);

describe('the flows that use a request', () => {
  it('by its collection and id: a copy of the collection has the same ids', () => {
    expect(ids(flowsUsing(flows, { collectionId: 'a', requestId: 'r1' }))).toEqual(['1']);
    expect(ids(flowsUsing(flows, { collectionId: 'b', requestId: 'r2' }))).toEqual([]);
  });
  it('search in the names of flows and of requests, as they are now', () => {
    const nameOf = (_: string, r: string) => ({ r1: 'Login' } as Record<string, string>)[r];
    expect(ids(searchFlows(flows, 'login', nameOf))).toEqual(['1', '2']);
    expect(ids(searchFlows(flows, 'login check', nameOf))).toEqual(['1']);
    expect(ids(searchFlows(flows, 'old name', nameOf))).toEqual(['1']); // one that is gone keeps the name it had
    expect(ids(searchFlows(flows, ' ', nameOf))).toEqual(['1', '2', '3']);
  });
  it('the flows that run such a flow count too, and a run takes the flows and the collections it needs', () => {
    const runs = (id: string, ...uses: string[]): ApilixFlow => ({ id, name: id, version: 1, edges: [], nodes: uses.map((flowId, i) => ({ id: `n${i}`, type: 'flow' as const, x: 0, y: 0, data: { flowId, name: flowId } })) });
    const all = [...flows, runs('4', '2'), runs('5', '4', '3'), runs('6', '6')];
    expect(ids(flowsUsing(all, { collectionId: 'b', requestId: 'r1' }))).toEqual(['2', '4', '5']);
    expect(ids(flowsLosing(all, [col('b')], new Set(['r1'])))).toEqual(['2', '4', '5']);
    expect(ids(withCallers(all, [all[5]]))).toEqual(['6']);
    const payload = buildFlowPayload(all[4], { flows: all, collections: [col('a'), col('b')], environments: [], activeEnvironmentId: null, globalVariables: {}, globalVariableMeta: {}, collectionVariables: {}, cookieJar: {}, databases: [], responseSchemas: [], schemaRunMode: 'warn' } as never);
    expect(ids(payload.flows as ApilixFlow[]).sort()).toEqual(['2', '3', '4']);
    expect((payload.collections as AppCollection[]).map(c => c._id)).toEqual(['b']);
    expect(Object.keys(payload.allowedDomains as object)).toEqual(['b']);
    const end = (values: unknown, id = 'e') => ({ id, type: 'end' as const, x: 0, y: 0, data: { values } });
    expect(flowOutputs({ ...flows[0], nodes: [end([{ name: ' token ' }, null, { name: '' }]), end([{ name: 'token' }, { name: 'id' }], 'e2'), end('x', 'e3')] } as never)).toEqual(['token', 'id']);
  });
  it('before a deletion: a request, a folder with what it holds, a collection', () => {
    expect(ids(flowsLosing(flows, [col('a')], new Set(['dir'])))).toEqual(['1']);
    expect(ids(flowsLosing(flows, [col('b')], new Set(['r1'])))).toEqual(['2']);
    expect(ids(flowsLosing(flows, [col('b')], new Set(['r2'])))).toEqual([]);
    expect(ids(flowsLosing(flows, [col('a'), col('b')], new Set(['b'])))).toEqual(['2']);
  });
  it('a script block: its collection goes with the run, and one without a collection is kept from every secret', () => {
    const scripted = (collectionId: string): ApilixFlow => ({ id: 's', name: 'S', version: 1, edges: [], nodes: [{ id: 'x', type: 'script', x: 0, y: 0, data: { collectionId, script: '1' } }] });
    const environment = { _id: 'e', name: 'E', values: [{ key: 'apiKey', value: 'v', enabled: true, secret: true }] };
    const sources = { flows: [], collections: [col('a'), col('b')], environments: [environment], activeEnvironmentId: 'e', globalVariables: {}, globalVariableMeta: {}, collectionVariables: {}, cookieJar: {}, databases: [], responseSchemas: [], schemaRunMode: 'warn', settings: { scriptSecretsAllowed: ['b'] } } as never;
    expect(buildFlowPayload(scripted('b'), sources).secretKeys).toEqual({ b: [] });
    expect(buildFlowPayload(scripted(''), sources).secretKeys).toEqual({ '': ['apiKey'] });
    // the secrets of a collection that may read them are kept from it too: a block can copy them into the flow
    const own = { ...(sources as object), collections: [{ ...col('b'), variable: [{ key: 'pw', type: 'secret', value: '' }] }] } as never;
    const both = { ...scripted(''), nodes: [...scripted('').nodes, { ...scripted('b').nodes[0], id: 'y' }] };
    expect(buildFlowPayload(both, own).secretKeys).toEqual({ b: [], '': ['apiKey', 'pw'] });
    expect(ids(flowsLosing([scripted('b')], [col('b')], new Set(['b'])))).toEqual(['s']);
    expect(ids(flowsLosing([scripted('b')], [col('b')], new Set(['r1'])))).toEqual([]);
  });
});
