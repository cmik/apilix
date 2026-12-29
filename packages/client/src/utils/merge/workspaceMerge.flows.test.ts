import { describe, it, expect } from 'vitest';
import { applyFlowResolution, mergeWorkspaces, resolutionError } from './workspaceMerge';
import type { ApilixFlow, WorkspaceData } from '../../types';

const ws = (flows?: ApilixFlow[]): WorkspaceData => ({
  collections: [], environments: [], activeEnvironmentId: null, collectionVariables: {}, globalVariables: {},
  cookieJar: {}, mockCollections: [], mockRoutes: [], mockPort: 3002, ...(flows ? { flows } : {}),
});
const f = (id: string, name = id, x = 0, updatedAt = ''): ApilixFlow => ({ id, name, version: 1, nodes: [{ id: 's', type: 'start', x, y: 0, data: {} }], edges: [], updatedAt });

describe('merging flows', () => {
  it('keeps what each side added and changed, and drops what one side deleted', () => {
    const { merged, conflicts } = mergeWorkspaces(ws([f('a'), f('b'), f('gone')]), ws([f('a', 'mine'), f('b'), f('l'), f('gone')]), ws([f('a'), f('b', 'theirs'), f('r')]));
    expect(conflicts).toEqual([]);
    expect(merged.flows!.map((x) => `${x.id}:${x.name}`)).toEqual(['a:mine', 'b:theirs', 'l:l', 'r:r']);
  });

  it('a remote from an older version, without flows, deletes nothing', () => {
    expect(mergeWorkspaces(ws([f('a')]), ws([f('a'), f('l')]), ws()).merged.flows!.map((x) => x.id)).toEqual(['a', 'l']);
    expect(mergeWorkspaces(ws([f('a')]), ws(), ws([f('a')])).merged.flows!.map((x) => x.id)).toEqual(['a']);
    expect(mergeWorkspaces(ws(), ws(), ws()).merged.flows).toBeUndefined();
  });

  it('blocks moved on both sides are not a conflict; the same flow edited on both sides is one', () => {
    const moved = mergeWorkspaces(ws([f('a')]), ws([f('a', 'a', 10, '1')]), ws([f('a', 'a', 20, '2')]));
    expect(moved.conflicts).toEqual([]);
    expect(moved.merged.flows![0].nodes[0].x).toBe(10);
    const both = mergeWorkspaces(ws([f('a')]), ws([f('a', 'mine')]), ws([f('a', 'theirs')]));
    expect(both.conflicts).toMatchObject([{ id: 'a', domain: 'flow', kind: 'field-overlap', label: 'mine' }]);
    expect(both.merged.flows![0].name).toBe('mine');
  });

  it('applies the choice made in the conflict window', () => {
    const { merged, conflicts } = mergeWorkspaces(ws([f('a')]), ws([]), ws([f('a', 'theirs')]));
    expect(conflicts[0].kind).toBe('delete-vs-edit');
    expect(merged.flows!.map((x) => x.name)).toEqual(['theirs']); // kept until the user decides
    applyFlowResolution(merged, 'a', conflicts[0].remote);
    expect(merged.flows!.map((x) => x.name)).toEqual(['theirs']);
    applyFlowResolution(merged, 'a', '{"not":"a flow"}');
    applyFlowResolution(merged, 'a', '{bad');
    expect(merged.flows).toHaveLength(1);
    expect(resolutionError(conflicts[0], '{bad')).toMatch(/JSON/);
    expect(resolutionError(conflicts[0], '{"id":"a","name":"no edges","nodes":[]}')).toMatch(/not a flow/);
    expect(resolutionError(conflicts[0], conflicts[0].remote)).toBeNull();
    applyFlowResolution(merged, 'a', '');
    expect(merged.flows).toEqual([]);
  });
});
