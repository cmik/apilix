import { describe, expect, it } from 'vitest';
import { checkFlow } from '@apilix/core/flow-model';
import type { ApilixFlow, AppAction, AppCollection, AppState } from '../types';
import { applyFlowImport, exportFlow, flowFilename, importProblem, planFlowImport, readFlowFile } from './flowFile';

const node = (id: string, type: string, data: object = {}) => ({ id, type, x: 0, y: 0, data }) as ApilixFlow['nodes'][number];
const collection = (over: Partial<AppCollection> = {}): AppCollection => ({
  _id: 'c', info: { name: 'Shop', schema: '' }, event: [{ listen: 'test', script: { type: 'text/javascript', exec: ['apx.test("ok", () => {})'] } }],
  item: [{ id: 'dir', name: 'Orders', item: [{ id: 'r1', name: 'List', request: { method: 'GET', url: 'https://api.test/list', header: [], apilix: { schemaLinks: [{ schemaId: 'sc', match: '200' }] } } }] },
    { id: 'r2', name: 'Rows', request: { method: 'SQL', url: '', header: [], sql: { connectionId: 'd1', query: 'select 1' } } }],
  ...over,
} as AppCollection);
const sub: ApilixFlow = { id: 'f2', name: 'Pay', version: 1, nodes: [node('s', 'start'), node('q', 'request', { collectionId: 'c', requestId: 'r2', name: 'Rows' })], edges: [] };
const flow: ApilixFlow = { id: 'f1', name: 'Checkout', version: 1, edges: [{ id: 'e', from: 's', out: 'next', to: 'a' }], nodes: [
  node('s', 'start', { environmentId: 'e1', inputs: [] }), node('a', 'request', { collectionId: 'c', requestId: 'r1', name: 'List' }), node('b', 'flow', { flowId: 'f2', name: 'Pay', inputs: [] }), node('x', 'script', { collectionId: 'c', script: 'apx.flow.set("a", 1)' }),
] };
const state = (over: object = {}) => ({
  flows: [], collections: [], environments: [], databases: [], responseSchemas: [], globalVariables: {}, globalVariableMeta: {}, collectionVariables: {}, ...over,
}) as unknown as AppState;
const source = () => state({
  flows: [flow, sub], collections: [collection()], environments: [{ _id: 'e1', name: 'Staging', values: [] }], databases: [{ _id: 'd1', name: 'Main', type: 'postgres' }],
  responseSchemas: [{ id: 'sc', name: 'Order', schema: { type: 'object' }, version: 2, history: [{ version: 1, schema: {}, updatedAt: '' }] }],
});
const fileOf = (options = {}, from = source()) => readFlowFile(exportFlow(from.flows[0], from, { includeRequests: true, includeCredentials: false, ...options }).content);
const refs = (f: ApilixFlow) => f.nodes.filter(n => n.data.collectionId !== undefined).map(n => [n.data.collectionId, n.data.requestId]);

describe('the file of a flow', () => {
  it('brings its requests to an empty workspace, under new ids, with its scripts off', () => {
    const plan = planFlowImport(fileOf(), state());
    expect(plan.flows.map(f => f.name)).toEqual(['Checkout', 'Pay']);
    expect(plan.collections).toHaveLength(1);
    const [c] = plan.collections;
    expect(c._id).not.toBe('c');
    expect(c.info._postman_id).toBe('c');
    expect(refs(plan.flows[0])).toEqual([[c._id, 'r1'], [c._id, undefined]]);
    expect(refs(plan.flows[1])).toEqual([[c._id, 'r2']]);
    expect(plan.flows[0].id).not.toBe('f1');
    expect(plan.flows[0].nodes[2].data.flowId).toBe(plan.flows[1].id);
    expect(plan.schemas?.map(s => s.name)).toEqual(['Order']);
    expect(plan.waiting).toHaveLength(2);
    expect(c.event).toBeUndefined();
    expect(plan.flows[0].nodes[3].data.script).toBeUndefined();
    expect(plan.notes).toHaveLength(2);
    expect(plan.notes.join(' ')).toMatch(/"Main".*"Staging"/s);
    // only the review of the script is left
    const { issues } = checkFlow(plan.flows[0], { collections: plan.collections, environments: [], flows: plan.flows });
    expect(issues.filter(i => i.level === 'error').map(i => i.message)).toEqual([expect.stringContaining('waits for your review')]);
  });

  it('uses the requests that are already there, also those of an imported copy of the collection', () => {
    const copy = collection({ _id: 'copy', info: { name: 'Shop', schema: '', _postman_id: 'c' } });
    const plan = planFlowImport(fileOf(), state({ collections: [copy], environments: [{ _id: 'other', name: 'Staging', values: [] }] }));
    expect(plan.collections).toEqual([]);
    expect(plan.schemas).toBeNull();
    expect(plan.reused).toEqual(['Shop']);
    expect(refs(plan.flows[0])).toEqual([['copy', 'r1'], ['copy', undefined]]);
    expect(plan.flows[0].nodes[0].data.environmentId).toBe('other');
    expect(plan.notes).toEqual([]);
  });

  it('adds the requests again when asked, without two items of the same id', () => {
    const into = source();
    const plan = planFlowImport(fileOf(), into, false);
    const [c] = plan.collections;
    const id = c.item[0].item![0].id;
    expect(id).not.toBe('r1');
    expect(refs(plan.flows[0])[0]).toEqual([c._id, id]);
    expect(plan.flows.map(f => f.name)).toEqual(['Checkout 2', 'Pay 2']);
    expect(plan.flows[0].nodes[2].data.name).toBe('Pay 2');
    expect(c.item[1].request!.sql!.connectionId).toBe('d1');
  });

  it('finds the same database connection by its name', () => {
    const plan = planFlowImport(fileOf(), state({ databases: [{ _id: 'mine', name: 'Main', type: 'postgres' }, { _id: 'x', name: 'Main', type: 'mysql' }] }));
    expect(plan.collections[0].item[1].request!.sql!.connectionId).toBe('mine');
  });

  it('without its requests: finds them by id, or by name', () => {
    const file = fileOf({ includeRequests: false });
    const renamed = collection({ _id: 'z', item: [{ id: 'n1', name: 'List', request: { method: 'GET', url: '', header: [] } }, { id: 'n2', name: 'Rows', request: { method: 'GET', url: '', header: [] } }] as AppCollection['item'] });
    const plan = planFlowImport(file, state({ collections: [renamed] }));
    expect(refs(plan.flows[0])).toEqual([['z', 'n1'], ['z', undefined]]);
    expect(refs(plan.flows[1])).toEqual([['', '']]); // "Rows" is not the same kind of request
    expect(plan.notes[0]).toMatch(/^1 block without its request/);
    expect(planFlowImport(file, state()).notes[0]).toMatch(/^3 blocks without their request/);
    expect(refs(planFlowImport(file, state({ collections: [collection()] })).flows[1])).toEqual([['c', 'r2']]);
  });

  it('without its requests: one that was deleted does not take the others with it', () => {
    const left = collection({ info: { name: 'Renamed', schema: '' }, item: [collection().item[0]] });
    const plan = planFlowImport(fileOf({ includeRequests: false }), state({ collections: [left] }));
    expect(refs(plan.flows[0])).toEqual([['c', 'r1'], ['c', undefined]]);
    expect(plan.notes[0]).toMatch(/^1 block/);
  });

  it('needs the requests that its scripts run too', () => {
    const from = source();
    from.flows = [{ ...flow, nodes: [node('s', 'start'), node('a', 'request', { collectionId: 'c', requestId: 'r1' }), node('x', 'script', { collectionId: 'c', script: "apx.executeRequest('Rows')" })] }];
    const into = state({ collections: [collection({ item: [collection().item[0]] })] });
    expect(planFlowImport(fileOf({}, from), into).collections[0].item).toHaveLength(2);
    expect(planFlowImport(fileOf({ includeRequests: false }, from), into).notes[0]).toMatch(/run by a script: "Rows"/);
  });

  it('has the values the variables of a collection have now', () => {
    const from = { ...source(), collections: [collection({ variable: [{ key: 'base', value: 'old', disabled: true }, { key: 'base', value: 'older' }, { key: 'pwd', value: '', type: 'secret' }] })], collectionVariables: { c: { base: 'new', extra: 'v2', pwd: 'S3cret-1' } } };
    expect(fileOf({}, from as AppState).collections[0].variable).toEqual([{ key: 'base', value: 'new' }, { key: 'pwd', value: '', type: 'secret' }]);
    const told = exportFlow(from.flows[0], from as AppState, { includeRequests: true, includeCredentials: false });
    expect(told.warnings).toEqual([expect.stringMatching(/are not in the file: extra$/)]);
    expect(planFlowImport(readFlowFile(told.content), state()).notes[0]).toBe('Give their value to the secret variables: pwd.');
  });

  it('gives new ids to the folders too', () => {
    expect(planFlowImport(fileOf(), source(), false).collections[0].item[0].id).not.toBe('dir');
  });

  it('brings the schemas of its Script blocks, and says when one has another name', () => {
    const from = state({ flows: [{ ...flow, nodes: [node('s', 'start'), node('x', 'script', { collectionId: '', script: "apx.expect(1).to.matchSchema('Order')" })] }], responseSchemas: [{ id: 'sc', name: 'Order', schema: { type: 'object' }, version: 1 }] });
    for (const includeRequests of [true, false]) expect(planFlowImport(fileOf({ includeRequests }, from), state()).schemas?.map(s => s.name)).toEqual(['Order']);
    const plan = planFlowImport(fileOf({}, from), state({ responseSchemas: [{ id: 'mine', name: 'Order', schema: { type: 'string' }, version: 1 }] }));
    expect(plan.notes).toEqual([expect.stringContaining('"Order" is added as "Order (2)"')]);
    expect(planFlowImport(fileOf({}, from), state({ responseSchemas: [{ id: 'sc', name: 'Order', schema: { type: 'string' }, version: 1 }] })).notes).toEqual([expect.stringContaining('yours is used')]);
  });

  it('exports a script that waits for a review as it was received', () => {
    const waiting = { ...flow, nodes: [node('s', 'start'), node('x', 'script', { collectionId: '', apilixPendingScript: 'let a = 1' })] };
    expect(fileOf({}, state({ flows: [waiting] })).flow.nodes[1].data).toEqual({ collectionId: '', apilixPendingScript: 'let a = 1' });
    expect(planFlowImport(fileOf({}, state({ flows: [waiting] })), state()).waiting).toHaveLength(1);
  });

  it('is refused when it is not one, or when there is no room', () => {
    expect(() => readFlowFile('{')).toThrow('This file is not JSON');
    expect(() => readFlowFile('{"info":{},"item":[]}')).toThrow('not a flow file');
    const plan = planFlowImport(fileOf(), state());
    expect(importProblem(plan, state())).toBe('');
    expect(importProblem(plan, state({ flows: Array(199).fill(flow) }))).toMatch(/200 flows at most/);
  });

  it('adds the schemas and the collections before the flows', () => {
    const done: AppAction[] = [];
    applyFlowImport(planFlowImport(fileOf(), state()), a => done.push(a));
    expect(done.map(a => a.type)).toEqual(['SCHEMA_SET_ALL', 'ADD_COLLECTION', 'FLOW_ADD', 'FLOW_ADD']);
  });

  it('has a name that a disk accepts', () => {
    expect(flowFilename('Créer / payer: "x"')).toBe('Créer payer x.flow.json');
    expect(flowFilename('///')).toBe('flow.flow.json');
  });
});
