import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  addToHistory, analyzeCollection, defaultHistoryMode, historyModeOf, isDesktopApp, runsForAnalysis, unstableById,
  HISTORY_PER_COLLECTION, HISTORY_TOTAL, HISTORY_MAX_RESULTS, MAX_ANALYSED_RUNS,
} from './runHistory';
import type { SavedRunnerRun } from '../types';

afterEach(() => vi.unstubAllGlobals());

function run(id: string, collectionId: string, timestamp: number, passed = true, results = 1): SavedRunnerRun {
  return {
    id, name: id, collectionId, collectionName: 'C', timestamp,
    iterations: [{ iteration: 1, dataRow: {}, results: Array.from({ length: results }, (_, n) => ({
      requestId: `r${n}`, name: `R${n}`, method: 'GET', url: `http://x/${n}?secret=1`, status: passed ? 200 : 500, responseTime: 10,
      body: 'BIG', requestHeaders: { Authorization: 'Bearer T' },
      testResults: [{ name: 'ok', passed }],
    })) }],
    config: {} as SavedRunnerRun['config'], summary: { requests: results, passed: 0, failed: 0, errors: 0 },
  } as unknown as SavedRunnerRun;
}

describe('history mode', () => {
  it('defaults to complete on the desktop app and simple on the web', () => {
    expect(defaultHistoryMode(true)).toBe('full');
    expect(defaultHistoryMode(false)).toBe('simple');
    expect(historyModeOf({}, true)).toBe('full');
    expect(historyModeOf({}, false)).toBe('simple');
  });

  it('the setting wins over the default, and an unknown value is ignored', () => {
    expect(historyModeOf({ runHistoryMode: 'simple' }, true)).toBe('simple');
    expect(historyModeOf({ runHistoryMode: 'full' }, false)).toBe('full');
    expect(historyModeOf({ runHistoryMode: 'nope' as never }, true)).toBe('full');
  });

  it('detects the desktop app from the Electron bridge', () => {
    vi.stubGlobal('window', {});
    expect(isDesktopApp()).toBe(false);
    vi.stubGlobal('window', { electronAPI: {} });
    expect(isDesktopApp()).toBe(true);
  });
});

describe('addToHistory', () => {
  it('keeps a compact copy, newest first, without bodies, headers or query strings', () => {
    const h = addToHistory([], run('a', 'c1', 1));
    expect(h).toHaveLength(1);
    const text = JSON.stringify(h);
    expect(text).not.toContain('BIG');
    expect(text).not.toContain('Bearer');
    expect(text).not.toContain('secret=1');
    expect(addToHistory(h, run('b', 'c1', 2)).map(e => e.id)).toEqual(['b', 'a']);
  });

  it('does not add the same run twice, an empty run, or a run that is too big', () => {
    const h = addToHistory([], run('a', 'c1', 1));
    expect(addToHistory(h, run('a', 'c1', 1))).toBe(h);
    expect(addToHistory(h, run('e', 'c1', 2, true, 0))).toBe(h);
    expect(addToHistory(h, run('big', 'c1', 3, true, HISTORY_MAX_RESULTS + 1))).toBe(h);
  });

  it('keeps at most 50 per collection and 300 overall', () => {
    let h: ReturnType<typeof addToHistory> = [];
    for (let i = 0; i < 60; i++) h = addToHistory(h, run(`a${i}`, 'c1', i));
    expect(h.filter(e => e.collectionId === 'c1')).toHaveLength(HISTORY_PER_COLLECTION);
    expect(h[0].id).toBe('a59');
    h = addToHistory(h, run('b0', 'c2', 100));
    expect(h.filter(e => e.collectionId === 'c2')).toHaveLength(1);
    for (let c = 0; c < 10; c++) for (let i = 0; i < 40; i++) h = addToHistory(h, run(`x${c}-${i}`, `k${c}`, 200 + i));
    expect(h.length).toBeLessThanOrEqual(HISTORY_TOTAL);
  });
});

describe('runsForAnalysis', () => {
  const src = {
    savedRuns: [run('s1', 'c1', 10), run('other', 'c2', 11)],
    recentRuns: [run('r1', 'c1', 30), run('s1', 'c1', 10)],
    runHistory: addToHistory(addToHistory([], run('h1', 'c1', 20)), run('r1', 'c1', 30)),
  };

  it('simple mode: recent and saved runs of the collection, each once, oldest first', () => {
    expect(runsForAnalysis('simple', 'c1', src).map(r => r.id)).toEqual(['s1', 'r1']);
  });

  it('complete mode: adds the history, a run kept in several places counting once', () => {
    expect(runsForAnalysis('full', 'c1', src).map(r => r.id)).toEqual(['s1', 'h1', 'r1']);
  });
});

describe('a run counted once and in order', () => {
  const copyOf = (r: SavedRunnerRun, id: string, over: Partial<SavedRunnerRun> = {}): SavedRunnerRun => ({ ...r, id, ...over });

  it('a saved copy of a recent run (new id, same sourceId) counts once, in the complete history too', () => {
    const original = { ...run('a', 'c1', 10), sourceId: 'a', executedAt: 10 } as SavedRunnerRun;
    const saved = copyOf(original, 'saved-copy', { name: 'My run' });
    const history = addToHistory([], original);
    const runs = runsForAnalysis('full', 'c1', { recentRuns: [original], savedRuns: [saved], runHistory: history });
    expect(runs).toHaveLength(1);
    expect(addToHistory(history, saved)).toBe(history);
  });

  it('editing a saved run does not move it in the chronology (executedAt wins over timestamp)', () => {
    const old = { ...run('old', 'c1', 5), sourceId: 'old', executedAt: 5 } as SavedRunnerRun;
    const edited = copyOf(old, 'old', { timestamp: 999 });
    const newer = { ...run('new', 'c1', 50), sourceId: 'new', executedAt: 50 } as SavedRunnerRun;
    expect(runsForAnalysis('simple', 'c1', { recentRuns: [newer], savedRuns: [edited], runHistory: [] }).map(r => [r.id, r.timestamp])).toEqual([['old', 5], ['new', 50]]);
  });

  it('runs recorded before these fields existed still work (id and timestamp)', () => {
    expect(runsForAnalysis('simple', 'c1', { recentRuns: [run('x', 'c1', 3)], savedRuns: [], runHistory: [] }).map(r => [r.id, r.timestamp])).toEqual([['x', 3]]);
  });

  it('keeps the most recent runs only, so many saved runs cannot break the analysis', () => {
    const many = Array.from({ length: 1200 }, (_, i) => run(`s${i}`, 'c1', i));
    const runs = runsForAnalysis('simple', 'c1', { recentRuns: [], savedRuns: many, runHistory: [] });
    expect(runs).toHaveLength(MAX_ANALYSED_RUNS);
    expect(runs[runs.length - 1].id).toBe('s1199');
    expect(() => analyzeCollection('simple', 'c1', { recentRuns: [], savedRuns: many, runHistory: [] })).not.toThrow();
    expect(analyzeCollection('simple', 'c1', { recentRuns: [], savedRuns: many, runHistory: [] }).runs).toBe(MAX_ANALYSED_RUNS);
  });
});

describe('analyzeCollection', () => {
  it('finds the request that fails now and then, from the complete history only', () => {
    const outcomes = [true, false, true, true];
    let history: ReturnType<typeof addToHistory> = [];
    outcomes.forEach((ok, i) => { history = addToHistory(history, run(`h${i}`, 'c1', i, ok)); });
    const src = { recentRuns: [], savedRuns: [], runHistory: history };
    const simple = analyzeCollection('simple', 'c1', src);
    expect(simple.runs).toBe(0);
    const full = analyzeCollection('full', 'c1', src);
    expect(full.runs).toBe(4);
    expect(full.items[0]).toMatchObject({ requestId: 'r0', status: 'flaky', failures: 1, observations: 4 });
    expect([...unstableById(full).keys()]).toEqual(['r0']);
  });

  it('only flaky and regressed requests are flagged in the results', () => {
    const mk = (id: string, status: string) => ({ requestId: id, status }) as never;
    const m = unstableById({ runs: 3, minRuns: 3, summary: {} as never, items: [mk('a', 'flaky'), mk('b', 'regressed'), mk('c', 'fixed'), mk('d', 'stable-fail'), mk('e', 'stable-pass')] });
    expect([...m.keys()]).toEqual(['a', 'b']);
  });
});
