import { analyzeFlakiness, compactRun } from '@apilix/core/run-flaky';
import type { AppSettings, RunHistoryEntry, RunHistoryMode, SavedRunnerRun } from '../types';

export const HISTORY_PER_COLLECTION = 50;
export const HISTORY_TOTAL = 300;
/** A run with more results than this is not kept in the history (it would weigh too much to store). */
export const HISTORY_MAX_RESULTS = 5000;
/** The analysis looks at the most recent runs only (saved runs are not limited in number). */
export const MAX_ANALYSED_RUNS = 200;

/** The execution a run comes from: a saved copy shares it with the run it was saved from. */
export function executionId(run: Pick<SavedRunnerRun, 'id' | 'sourceId'>): string {
  return run.sourceId ?? run.id;
}

/** When the execution happened; `timestamp` moves when a saved run is edited. */
export function executionTime(run: Pick<SavedRunnerRun, 'timestamp' | 'executedAt'>): number {
  return run.executedAt ?? run.timestamp;
}

export interface FlakyItem {
  requestId?: string;
  name: string;
  method: string;
  url: string;
  observations: number;
  passes: number;
  failures: number;
  retriedPasses: number;
  failRate: number;
  lastOutcome: 'pass' | 'fail';
  status: 'stable-pass' | 'stable-fail' | 'regressed' | 'fixed' | 'flaky';
  tests: Array<{ name: string; observations: number; failures: number; failRate: number; status: string }>;
}

export interface FlakyAnalysis {
  runs: number;
  minRuns: number;
  items: FlakyItem[];
  summary: { requests: number; flaky: number; regressed: number; fixed: number; stableFail: number; stablePass: number; insufficient: number };
}

/** The desktop app keeps files, the web app only has localStorage (about 5 MB for everything). */
export function isDesktopApp(): boolean {
  return typeof window !== 'undefined' && !!(window as unknown as { electronAPI?: unknown }).electronAPI;
}

export function defaultHistoryMode(desktop: boolean): RunHistoryMode {
  return desktop ? 'full' : 'simple';
}

export function historyModeOf(settings: Pick<AppSettings, 'runHistoryMode'>, desktop: boolean = isDesktopApp()): RunHistoryMode {
  return settings.runHistoryMode === 'simple' || settings.runHistoryMode === 'full' ? settings.runHistoryMode : defaultHistoryMode(desktop);
}

function resultCount(run: SavedRunnerRun): number {
  let n = 0;
  for (const it of run.iterations) n += it.results.length;
  return n;
}

/**
 * Add a finished run to the history (newest first): at most 50 per collection and 300 overall.
 * A run with no result, or too big, is not kept. A run already in the history is not added twice.
 */
export function addToHistory(history: RunHistoryEntry[], run: SavedRunnerRun): RunHistoryEntry[] {
  const count = resultCount(run);
  const id = executionId(run);
  if (count === 0 || count > HISTORY_MAX_RESULTS || history.some(h => h.id === id)) return history;
  const entry: RunHistoryEntry = {
    id,
    collectionId: run.collectionId,
    timestamp: executionTime(run),
    run: compactRun(run) as RunHistoryEntry['run'],
  };
  const next = [entry, ...history];
  const seen = new Map<string, number>();
  return next
    .filter(h => {
      const n = (seen.get(h.collectionId) ?? 0) + 1;
      seen.set(h.collectionId, n);
      return n <= HISTORY_PER_COLLECTION;
    })
    .slice(0, HISTORY_TOTAL);
}

export interface RunSources {
  recentRuns: SavedRunnerRun[];
  savedRuns: SavedRunnerRun[];
  runHistory: RunHistoryEntry[];
}

/** The runs of a collection the analysis looks at, oldest first, each run once. */
export function runsForAnalysis(mode: RunHistoryMode, collectionId: string, src: RunSources): Array<{ id: string; timestamp: number; iterations: unknown[] }> {
  const byId = new Map<string, { id: string; timestamp: number; iterations: unknown[] }>();
  const take = (id: string, timestamp: number, iterations: unknown[]) => { if (!byId.has(id)) byId.set(id, { id, timestamp, iterations }); };
  for (const r of src.savedRuns) if (r.collectionId === collectionId) take(executionId(r), executionTime(r), r.iterations);
  for (const r of src.recentRuns) if (r.collectionId === collectionId) take(executionId(r), executionTime(r), r.iterations);
  if (mode === 'full') {
    for (const h of src.runHistory) if (h.collectionId === collectionId) take(h.id, h.timestamp, h.run.iterations);
  }
  return [...byId.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-MAX_ANALYSED_RUNS);
}

export function analyzeCollection(mode: RunHistoryMode, collectionId: string, src: RunSources, minRuns?: number): FlakyAnalysis {
  try {
    return analyzeFlakiness(runsForAnalysis(mode, collectionId, src), minRuns === undefined ? {} : { minRuns }) as FlakyAnalysis;
  } catch {
    // Never break the Runner for a statistic.
    return { runs: 0, minRuns: minRuns ?? 3, items: [], summary: { requests: 0, flaky: 0, regressed: 0, fixed: 0, stableFail: 0, stablePass: 0, insufficient: 0 } };
  }
}

/** Requests worth a warning in the results: flaky or regressed, by request id. */
export function unstableById(analysis: FlakyAnalysis): Map<string, FlakyItem> {
  const map = new Map<string, FlakyItem>();
  for (const item of analysis.items) {
    if (item.requestId && (item.status === 'flaky' || item.status === 'regressed')) map.set(item.requestId, item);
  }
  return map;
}
