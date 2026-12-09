import { diffRuns } from '@apilix/core/run-diff';
import type { RunnerIteration } from '../types';

export type RunChange = 'regression' | 'fixed' | 'still-failing' | 'changed' | 'unchanged' | 'added' | 'removed';

export interface RunSide {
  status?: number;
  error?: string;
  failed: boolean;
  testsPassed: number;
  testsFailed: number;
  responseTime?: number;
  size?: number;
}

export interface RunDiffEntry {
  iteration: number;
  requestId?: string;
  name: string;
  method: string;
  url: string;
  change: RunChange;
  base: RunSide | null;
  head: RunSide | null;
  statusChanged?: boolean;
  tests?: { newlyFailing: string[]; newlyPassing: string[]; added: string[]; removed: string[] };
  timeDeltaMs?: number;
  timeDeltaPct?: number;
  timeChange?: 'slower' | 'faster' | null;
}

export interface RunDiffSummary {
  total: number;
  regressions: number;
  fixed: number;
  stillFailing: number;
  changed: number;
  unchanged: number;
  added: number;
  removed: number;
  statusChanges: number;
  slower: number;
  faster: number;
  baseAverageMs?: number;
  headAverageMs?: number;
}

export interface RunDiff {
  matchedBy: 'requestId' | 'name';
  entries: RunDiffEntry[];
  summary: RunDiffSummary;
}

/** Same matching and classification as `apilix compare` (see @apilix/core/run-diff). */
export function compareRuns(base: RunnerIteration[], head: RunnerIteration[]): RunDiff {
  return diffRuns({ iterations: base }, { iterations: head }) as RunDiff;
}

/** Entries worth showing when "only differences" is on: anything that is not an unchanged request, or got slower/faster. */
export function isNotable(entry: RunDiffEntry): boolean {
  return entry.change !== 'unchanged' || !!entry.timeChange;
}
