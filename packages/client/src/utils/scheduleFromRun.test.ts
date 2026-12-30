import { describe, it, expect } from 'vitest';
import { addPreset, freePresetName, scheduleFromRun, scheduleUnavailableReason } from './scheduleFromRun';
import { presetsOf, resolvePreset } from './runPresets';
import type { AppCollection, AppEnvironment, RunnerRunConfig, SavedRunnerRun } from '../types';

const req = (id: string) => ({ id, name: id, request: { method: 'GET', url: { raw: 'http://x' } } });
const col = (presets?: unknown[]) => ({ _id: 'c', info: { name: 'Shop' }, item: ['a', 'b', 'c'].map(req), ...(presets ? { apilix: { presets } } : {}) }) as unknown as AppCollection;
const envs = [{ _id: 'e', name: 'Prod', values: [] }] as unknown as AppEnvironment[];
const run = (config: Partial<RunnerRunConfig> = {}, dataRow: Record<string, string> = {}) => ({
  id: 'r', summary: { requests: 1, passed: 1, failed: 0, errors: 0 }, iterations: [{ iteration: 1, dataRow, results: [] }],
  config: { collectionId: 'c', selectedRequestIds: ['a', 'b', 'c'], executionOrder: ['a', 'b', 'c'], iterations: 1, delay: 0, executeChildRequests: false, conditionalExecution: true, maxRetries: 0, environmentId: null, ...config },
}) as unknown as SavedRunnerRun;
const make = (r: SavedRunnerRun, c = col()) => scheduleFromRun(r, c, envs, () => 'new');

describe('scheduleFromRun', () => {
  it('needs no preset for every request with the default options', () => {
    expect(make(run({ environmentId: 'e' }))).toEqual({ name: 'Shop (Prod)', collectionId: 'c', environmentId: 'e', notes: [] });
  });

  it('keeps the requests, their order and the options', () => {
    const c = col();
    const { newPreset, notes } = make(run({ selectedRequestIds: ['a', 'c'], executionOrder: ['c', 'b', 'a'], iterations: 2, maxRetries: 3, retryOn: 'errors', budgetMaxMs: 500 }), c);
    expect(notes).toEqual([]);
    expect(resolvePreset(newPreset!, c)).toMatchObject({ order: ['c', 'a'], options: { iterations: 2, maxRetries: 3, retryOn: 'errors', budgetMaxMs: 500 } });
  });

  it('uses the preset that runs the same thing', () => {
    const c = col([{ id: 'p0', name: 'Other', requestIds: ['b'] }, { id: 'p', name: 'Smoke', requestIds: ['a'], retryDelay: 5 }]);
    const draft = make(run({ selectedRequestIds: ['a'], executionOrder: ['a'] }), c);
    expect(draft.presetId).toBe('p');
    expect(draft.newPreset).toBeUndefined();
    expect(make(run({ selectedRequestIds: ['a'], executionOrder: ['a'], delay: 10 }), c).newPreset).toBeDefined();
  });

  it('says what will differ from the run', () => {
    expect(make(run({}, { user: 'ada' })).notes.join()).toContain('has no data');
    expect(make({ ...run(), summary: { requests: 1, passed: 0, failed: 0, errors: 0 } }).notes.join()).toContain('No test or assertion');
    expect(make(run({ mockServer: true })).notes.join()).toContain('real addresses');
    expect(make(run({ rerunOf: { id: 'x', name: 'x' } })).notes.join()).toContain('failed requests');
    expect(make(run({ environmentId: undefined })).notes.join()).toContain('does not say which environment');
    expect(make(run({ environmentId: 'gone', environmentName: 'Old' })).notes.join()).toContain('"Old", no longer exists');
    const lost = make(run({ selectedRequestIds: ['a', 'z'], executionOrder: ['z', 'a'] }));
    expect(lost.notes).toEqual(['1 request of the run no longer exists and will not run.']);
    expect(lost.newPreset?.requestIds).toEqual(['a']);
  });

  it('says so when the collection holds no more presets', () => {
    const full = col(Array.from({ length: 50 }, (_, i) => ({ id: `p${i}`, name: `P${i}`, iterations: 5 })));
    const draft = make(run({ iterations: 2 }), full);
    expect(draft.newPreset).toBeUndefined();
    expect(draft.notes.join()).toContain('already has 50 presets');
  });

  it('tells when a run cannot be scheduled', () => {
    expect(scheduleUnavailableReason(run(), col(), false)).toBeNull();
    expect(scheduleUnavailableReason(run(), col(), true)).toContain('local agent');
    expect(scheduleUnavailableReason(run(), undefined, false)).toContain('collection');
    expect(scheduleUnavailableReason(run({ selectedRequestIds: ['z'], executionOrder: ['z'] }), col(), false)).toContain('requests');
  });

  it('finds a free name and keeps the other presets', () => {
    const c = col([{ id: 'p', name: 'Shop' }, { id: 'q', name: 'shop 2' }]);
    expect(freePresetName(c, ' Shop ')).toBe('Shop 3');
    expect(freePresetName(col([{ id: 'p', name: 'x'.repeat(80) }]), 'x'.repeat(80))).toBe('x'.repeat(78) + ' 2');
    expect(presetsOf(addPreset(c, { id: 'n', name: 'N' })).map(p => p.id)).toEqual(['p', 'q', 'n']);
  });
});
