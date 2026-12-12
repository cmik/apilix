import { vi, describe, it, expect } from 'vitest';

vi.mock('./api', () => ({ API_BASE: '/api', executeRequest: vi.fn() }));
vi.mock('./utils/storageDriver', () => ({}));
vi.mock('./utils/snapshotEngine', () => ({}));

import { appReducer, initialState } from './store';
import type { AppState, SavedRunnerRun } from './types';

const run = (id: string): SavedRunnerRun => ({
  id, name: id, collectionId: 'c1', collectionName: 'C', timestamp: 1,
  iterations: [{ iteration: 1, dataRow: {}, results: [{ requestId: 'r', name: 'R', method: 'GET', url: 'u', status: 200, responseTime: 1, testResults: [{ name: 't', passed: true }] }] }],
  config: {}, summary: { requests: 1, passed: 1, failed: 0, errors: 0 },
} as unknown as SavedRunnerRun);

describe('ADD_RECENT_RUN and the run history', () => {
  it('keeps a compact copy in complete mode', () => {
    const s = appReducer({ ...initialState, settings: { runHistoryMode: 'full' } }, { type: 'ADD_RECENT_RUN', payload: run('a') });
    expect(s.recentRuns.map(r => r.id)).toEqual(['a']);
    expect(s.runHistory.map(h => h.id)).toEqual(['a']);
  });

  it('keeps nothing in simple mode', () => {
    const s = appReducer({ ...initialState, settings: { runHistoryMode: 'simple' } }, { type: 'ADD_RECENT_RUN', payload: run('a') });
    expect(s.recentRuns).toHaveLength(1);
    expect(s.runHistory).toEqual([]);
  });

  it('the history outlives the 5 recent runs', () => {
    let s: AppState = { ...initialState, settings: { runHistoryMode: 'full' } };
    for (let i = 0; i < 8; i++) s = appReducer(s, { type: 'ADD_RECENT_RUN', payload: run(`r${i}`) });
    expect(s.recentRuns).toHaveLength(5);
    expect(s.runHistory).toHaveLength(8);
  });

  it('SET_RUN_HISTORY replaces the history', () => {
    const s = appReducer({ ...initialState, settings: { runHistoryMode: 'full' } }, { type: 'ADD_RECENT_RUN', payload: run('a') });
    expect(appReducer(s, { type: 'SET_RUN_HISTORY', payload: [] }).runHistory).toEqual([]);
  });
});
