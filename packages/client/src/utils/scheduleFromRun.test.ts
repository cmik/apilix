import { describe, it, expect } from 'vitest';
import { addPreset, freePresetName, scheduleFromRun, scheduleUnavailableReason } from './scheduleFromRun';
import { presetsOf, resolvePreset } from './runPresets';
import type { AppCollection, AppEnvironment, RunnerRunConfig, SavedRunnerRun } from '../types';

const req = (id: string) => ({ id, name: id, request: { method: 'GET', url: { raw: 'http://x' } } });
const col = (presets?: unknown[]) => ({ _id: 'c', info: { name: 'Shop' }, item: ['a', 'b', 'c'].map(req), ...(presets ? { apilix: { presets } } : {}) }) as unknown as AppCollection;
const envs = [{ _id: 'e', name: 'Prod', values: [] }] as unknown as AppEnvironment[];
const run = (config: Partial<RunnerRunConfig> = {}, dataRow: Record<string, string> = {}) => ({
  id: 'r', summary: { requests: 1, passed: 1, failed: 0, errors: 0 }, iterations: [{ iteration: 1, dataRow, results: [{ requestId: 'a', name: 'a', url: 'http://x', testResults: [{ name: 't', passed: true, error: null }] }] }],
  config: { collectionId: 'c', selectedRequestIds: ['a', 'b', 'c'], executionOrder: ['a', 'b', 'c'], iterations: 1, delay: 0, executeChildRequests: false, conditionalExecution: true, maxRetries: 0, environmentId: null, ...config },
}) as unknown as SavedRunnerRun;
const make = (r: SavedRunnerRun, c = col()) => scheduleFromRun(r, c, envs, () => 'new');
const tested = (testResults: unknown[]) => ({ ...run(), iterations: [{ iteration: 1, dataRow: {}, results: [{ requestId: 'a', name: 'a', url: 'http://x', testResults }] }] }) as unknown as SavedRunnerRun;
const texts = (r: SavedRunnerRun) => make(r).notes.map(n => n.text).join();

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
    expect(texts(run({}, { user: 'ada' }))).toContain('has no data');
    expect(texts(tested([]))).toContain('No test or assertion');
    expect(texts(run({ mockServer: true }))).toContain('real addresses');
    expect(texts(run({ rerunOf: { id: 'x', name: 'x' } }))).toContain('failed requests');
    expect(texts(run({ environmentId: undefined }))).toContain('does not say which environment');
    expect(texts(run({ environmentId: 'gone', environmentName: 'Old' }))).toContain('"Old", no longer exists');
    const lost = make(run({ selectedRequestIds: ['a', 'z'], executionOrder: ['z', 'a'] }));
    expect(lost.notes).toEqual([{ text: '1 request of the run no longer exists and will not run.', about: 'requests' }]);
    expect(lost.newPreset?.requestIds).toEqual(['a']);
  });

  it('does not take the time budget for a test', () => {
    expect(texts(tested([{ name: 'Budget', passed: true, error: null, budget: true }]))).toContain('No test or assertion');
    expect(texts(tested([{ name: 'ok', passed: false, error: 'x' }]))).toBe('');
  });

  it('mentions the requests a jump leaves out', () => {
    const jump = (to: string, extra = {}) => ({ ...run(), iterations: [{ ...run().iterations[0], jumps: [{ afterName: 'a', to, via: 'name', ...extra }] }] }) as unknown as SavedRunnerRun;
    expect(texts(jump('c'))).toContain('jump over some requests (b)');
    expect(texts(jump('c', { via: 'id', targetId: 'c' }))).toContain('(b)');
    expect(texts(jump('b'))).toBe('');
  });

  it('does not blame missing tests when nothing answered', () => {
    expect(texts({ ...run(), summary: { requests: 2, passed: 0, failed: 0, errors: 2 } })).toBe('');
  });

  it('keeps the delays the run really had', () => {
    expect(make(run({ delay: 10000, maxRetries: 1, retryDelay: 60000 })).newPreset).toMatchObject({ delay: 5000, retryDelay: 30000 });
  });

  it('does not repeat the iterations of a data file or of another run', () => {
    expect(make(run({ iterations: 50 }, { user: 'ada' })).newPreset).toBeUndefined();
    expect(make(run({ iterations: 50, rerunOf: { id: 'x', name: 'x' }, conditionalExecution: false })).newPreset?.iterations).toBe(1);
  });

  it('takes a preset that stops at a failure or follows tags only when the run came from it', () => {
    const config = { selectedRequestIds: ['a'], executionOrder: ['a'] };
    const c = col([{ id: 'ci', name: 'CI', requestIds: ['a'], bail: true }]);
    expect(make(run(config), c).presetId).toBeUndefined();
    expect(make(run({ ...config, presetId: 'ci' }), c).presetId).toBe('ci');
    expect(make(run({ ...config, presetId: 'ci', iterations: 2 }), c).newPreset).toBeDefined();
  });

  it('mentions the requests scripts jump to and the cookies of the app', () => {
    const r = { ...run({ selectedRequestIds: ['a'], executionOrder: ['a'] }), iterations: [{ iteration: 1, dataRow: {}, results: [{ requestId: 'a', name: 'a', url: 'https://api.x.test/a' }, { requestId: 'b', name: 'Profile', url: 'https://api.x.test/b' }] }] } as unknown as SavedRunnerRun;
    expect(texts(r)).toContain('not selected (Profile)');
    const cookies = (domain: string, cookie = {}) => scheduleFromRun(r, col(), envs, () => 'new', { [domain]: [cookie] } as never).notes.map(n => n.text).join();
    expect(cookies('x.test')).toContain('starts without them');
    expect(cookies('x.test', { enabled: false })).not.toContain('starts without them');
    expect(cookies('x.test', { expires: '2001-01-01T00:00:00Z' })).not.toContain('starts without them');
    expect(cookies('test.other')).not.toContain('starts without them');
  });

  it('says so when the collection holds no more presets', () => {
    const full = col(Array.from({ length: 50 }, (_, i) => ({ id: `p${i}`, name: `P${i}`, iterations: 5 })));
    const draft = make(run({ iterations: 2, rerunOf: { id: 'x', name: 'x' }, delay: 5 }), full);
    expect(draft.notes).toHaveLength(1);
    expect(draft.newPreset).toBeUndefined();
    expect(draft.notes.map(n => n.text).join()).toContain('already has 50 presets');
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
