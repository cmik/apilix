import { collectFailedPairs } from '@apilix/core/rerun-select';
import type { CollectionItem, RunnerIteration } from '../types';

/**
 * Plan for running again only the failed requests of a finished run.
 * Matching is done by @apilix/core (same code as `apilix run --rerun-failed`):
 * by request id, and for runs recorded before ids existed by name + method + URL.
 */
export interface RerunPlan {
  /** Failed (iteration, request) pairs that exist in the collection. Empty = nothing to run. */
  only: Array<{ iteration: number; requestId: string }>;
  /** One data row per iteration that has a failure. */
  dataRows: Array<Record<string, string>>;
  /** Original iteration number of each data row. */
  iterationNumbers: number[];
  /** Ids of the requests to run, in the order of `order` (then any other). */
  requestIds: string[];
  /** Failed results that no longer match a request of the collection (deleted or renamed). */
  unmapped: Array<{ iteration: number; name: string }>;
  /** True when at least one match was made by name/method/URL, so it may be inexact. */
  legacy: boolean;
}

interface CoreRerunResult {
  pairs: RerunPlan['only'];
  dataRows: RerunPlan['dataRows'];
  iterationNumbers: number[];
  unmapped: RerunPlan['unmapped'];
  legacy: boolean;
}

function collectRequests(items: CollectionItem[], acc: CollectionItem[] = []): CollectionItem[] {
  for (const item of items) {
    if (item.item) collectRequests(item.item, acc);
    else if (item.request) acc.push(item);
  }
  return acc;
}

export function planRerun(
  iterations: RunnerIteration[],
  collectionItems: CollectionItem[],
  order: string[] = [],
): RerunPlan {
  const requests = collectRequests(collectionItems);
  const res = collectFailedPairs(iterations, requests) as CoreRerunResult;
  const wanted = new Set(res.pairs.map(p => p.requestId));
  const ordered = order.filter(id => wanted.has(id));
  const orderedSet = new Set(ordered);
  const rest = [...wanted].filter(id => !orderedSet.has(id));
  return {
    only: res.pairs,
    dataRows: res.dataRows,
    iterationNumbers: res.iterationNumbers,
    requestIds: [...ordered, ...rest],
    unmapped: res.unmapped,
    legacy: res.legacy,
  };
}

/** Why the button is disabled, or null when a re-run is possible. */
export function rerunUnavailableReason(plan: RerunPlan, failedCount: number): string | null {
  if (plan.only.length > 0) return null;
  if (failedCount === 0) return 'No failed request in this run';
  return 'The failed requests no longer exist in the collection';
}

export function describeRerun(plan: RerunPlan): string {
  const n = plan.only.length;
  let text = `Run again ${n} failed request${n === 1 ? '' : 's'}`;
  if (plan.dataRows.length > 1) text += ` across ${plan.dataRows.length} iterations`;
  if (plan.unmapped.length > 0) text += `. ${plan.unmapped.length} other failure(s) no longer exist in the collection and are skipped`;
  if (plan.legacy) text += '. This run predates request ids: matched by name, method and URL, may be inexact';
  return text;
}
