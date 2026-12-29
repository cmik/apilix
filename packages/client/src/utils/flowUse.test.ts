import { describe, it, expect } from 'vitest';
import type { ApilixFlow, AppCollection } from '../types';
import { flowsLosing, flowsUsing, searchFlows } from './flowUse';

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
  it('before a deletion: a request, a folder with what it holds, a collection', () => {
    expect(ids(flowsLosing(flows, [col('a')], new Set(['dir'])))).toEqual(['1']);
    expect(ids(flowsLosing(flows, [col('b')], new Set(['r1'])))).toEqual(['2']);
    expect(ids(flowsLosing(flows, [col('b')], new Set(['r2'])))).toEqual([]);
    expect(ids(flowsLosing(flows, [col('a'), col('b')], new Set(['b'])))).toEqual(['2']);
  });
});
