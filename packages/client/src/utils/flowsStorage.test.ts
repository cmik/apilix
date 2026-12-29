// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { appReducer as reducer, initialState } from '../store';
import type { ApilixFlow, WorkspaceData } from '../types';
import { filledFrom, hasContent, loadedShape } from './loadedShape';
import { deletions, sensitiveChanges } from './mcpBridge';
import { changedSince, noteWorkspaceState } from './syncGuard';
import { workspaceDataForSync, workspaceDataFromState } from './workspaceDataFromState';
import { buildWorkspaceExportPackage, parseWorkspaceExportPackage } from './workspaceExportUtils';

const flow: ApilixFlow = { id: 'f1', name: 'Checkout', version: 1, nodes: [{ id: 's', type: 'start', x: 1, y: 2, data: {} }], edges: [] };
const data = { ...workspaceDataFromState({ ...initialState, flows: [flow] }, []) } as WorkspaceData;
const workspace = { id: 'w2', name: 'W', createdAt: '', type: 'local' as const };

afterEach(() => noteWorkspaceState(null as never));

describe('flows are kept wherever a workspace goes', () => {
  it('open, switch, duplicate, restore', () => {
    expect(reducer(initialState, { type: 'HYDRATE_WORKSPACE', payload: { ...data, workspaces: [], activeWorkspaceId: 'w' } }).flows).toEqual([flow]);
    expect(reducer(initialState, { type: 'SWITCH_WORKSPACE', payload: { workspace, data } }).flows).toEqual([flow]);
    expect(reducer(initialState, { type: 'DUPLICATE_WORKSPACE', payload: { workspace, data } }).flows).toEqual([flow]);
    expect(reducer(initialState, { type: 'RESTORE_SNAPSHOT', payload: data }).flows).toEqual([flow]);
    expect(reducer({ ...initialState, flows: [flow] }, { type: 'CREATE_WORKSPACE', payload: workspace }).flows).toEqual([]);
  });

  it('a workspace saved before flows opens with none, and entries that are not flows are left out', () => {
    const { flows: _none, ...old } = data; void _none;
    expect(reducer({ ...initialState, flows: [flow] }, { type: 'SWITCH_WORKSPACE', payload: { workspace, data: old } }).flows).toEqual([]);
    expect(loadedShape({ ...data, flows: [null, flow, { id: 'x' }] as never }).flows).toEqual([flow]);
  });

  it('sync: sent, compared, watched, and not lost when the remote leaves them out', () => {
    expect(workspaceDataForSync({ ...initialState, flows: [flow] }, []).flows).toEqual([flow]);
    const { flows: _none, ...older } = data; void _none;
    expect(filledFrom(older, data).flows).toEqual([flow]);
    expect(hasContent({ ...older, flows: [flow] })).toBe(true);
    const start = { ...initialState, activeWorkspaceId: 'w', flows: [flow] };
    noteWorkspaceState({ ...start, flows: [{ ...flow, name: 'Edited meanwhile' }] });
    expect(changedSince('w', start as unknown as WorkspaceData)).toBe(true);
  });

  it('export and import of a workspace', () => {
    const pkg = JSON.parse(JSON.stringify(buildWorkspaceExportPackage('W', 'w', data)));
    expect(parseWorkspaceExportPackage(pkg).data.flows).toEqual([flow]);
  });

  it('an agent cannot change or drop a flow without the user being asked', () => {
    const changed = { ...flow, nodes: [{ ...flow.nodes[0], data: { environmentId: 'prod' } }] };
    expect(sensitiveChanges(data, { ...data, flows: [changed] }).map((c) => c.label)).toEqual(['Flow "Checkout"']);
    expect(sensitiveChanges(data, { ...data, flows: [{ ...flow, nodes: [{ ...flow.nodes[0], x: 99 }] }] })).toEqual([]);
    expect(deletions(data, { ...data, flows: [] })).toEqual(['Flow "Checkout"']);
    expect(deletions(data, { ...data, flows: [{ id: 'f1' }] as never })).toEqual(['Flow "Checkout"']);
    expect(deletions(data, data)).toEqual([]);
  });

  it('add, update and delete', () => {
    let s = reducer(initialState, { type: 'FLOW_ADD', payload: flow });
    expect(reducer(s, { type: 'FLOW_ADD', payload: flow })).toBe(s);
    s = reducer(s, { type: 'FLOW_UPDATE', payload: { id: 'f1', patch: { name: 'New' } } });
    expect(s.flows[0]).toEqual({ ...flow, name: 'New' });
    expect(reducer(s, { type: 'FLOW_DELETE', payload: 'f1' }).flows).toEqual([]);
  });
});
