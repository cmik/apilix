import { readPresets, sanitizePreset, MAX_PRESETS, MAX_NAME } from '@apilix/core/run-presets';
import type { AppCollection, RunPreset } from '../types';
import { getAllRequestIds } from './treeHelpers';
import { hasTagFilter, requestIdsMatching, NO_TAG_FILTER } from './itemTags';
import type { TagFilter } from './itemTags';

export { MAX_PRESETS, MAX_NAME };

/** Runner options a preset can hold (the Runner's own state, with its defaults). */
export interface PresetRunOptions {
  iterations: number;
  delay: number;
  executeChildRequests: boolean;
  conditionalExecution: boolean;
  maxRetries: number;
  retryDelay: number;
  retryBackoff: 'fixed' | 'exponential';
  retryOn: 'failures' | 'errors' | 'both';
  budgetMaxMs: number;
  budgetP95Ms: number;
}

export const DEFAULT_PRESET_OPTIONS: PresetRunOptions = {
  iterations: 1,
  delay: 0,
  executeChildRequests: false,
  conditionalExecution: true,
  maxRetries: 0,
  retryDelay: 1000,
  retryBackoff: 'fixed',
  retryOn: 'both',
  budgetMaxMs: 0,
  budgetP95Ms: 0,
};

/** The presets stored in a collection (`apilix.presets`), sanitised the same way as the CLI reads them. */
export function presetsOf(collection: AppCollection | undefined): RunPreset[] {
  return collection ? (readPresets(collection.apilix) as RunPreset[]) : [];
}

/** True when another preset (other than `exceptId`) already uses this name (case-insensitive). */
export function presetNameTaken(presets: RunPreset[], name: string, exceptId?: string): boolean {
  const wanted = name.trim().toLowerCase();
  return presets.some(p => p.id !== exceptId && p.name.toLowerCase() === wanted);
}

/**
 * Build a preset from the Runner's current state. The selection is stored in run order; when it is
 * every request of the collection in tree order, `requestIds` is left out so that requests added
 * later are run too (same meaning as for the CLI). With a tag filter, the filter is stored instead of
 * the requests, so requests tagged later are run too. `base` keeps fields the Runner does not show (bail).
 */
export function buildPreset(
  id: string,
  name: string,
  collection: AppCollection,
  executionOrder: string[],
  options: PresetRunOptions,
  base?: RunPreset,
  tagFilter: TagFilter = NO_TAG_FILTER,
): RunPreset | null {
  const allIds = getAllRequestIds(collection.item);
  const everything = executionOrder.length === allIds.length && executionOrder.every((rid, i) => rid === allIds[i]);
  const raw = {
    ...(base ?? {}),
    id,
    name,
    requestIds: everything || hasTagFilter(tagFilter) ? undefined : executionOrder,
    tags: tagFilter.include.length > 0 ? tagFilter.include : undefined,
    excludeTags: tagFilter.exclude.length > 0 ? tagFilter.exclude : undefined,
    iterations: options.iterations,
    delay: options.delay,
    executeChildRequests: options.executeChildRequests,
    conditionalExecution: options.conditionalExecution,
    maxRetries: options.maxRetries,
    retryDelay: options.retryDelay,
    retryBackoff: options.retryBackoff,
    retryOn: options.retryOn,
    budgetMaxMs: options.budgetMaxMs > 0 ? options.budgetMaxMs : undefined,
    budgetP95Ms: options.budgetP95Ms > 0 ? options.budgetP95Ms : undefined,
  };
  return sanitizePreset(raw) as RunPreset | null;
}

export interface ResolvedPreset {
  /** Requests to select, in run order (only those still in the collection). */
  order: string[];
  /** Requests of the preset that no longer exist. */
  missing: number;
  /** Runner options: the preset's values, defaults for the rest. */
  options: PresetRunOptions;
  /**
   * Tag filter the selection comes from. Empty when the preset also lists requests: the Runner then
   * shows the resulting selection, which a later update stores as a plain list.
   */
  tagFilter: TagFilter;
}

/** What applying a preset to the Runner means for this collection. */
export function resolvePreset(preset: RunPreset, collection: AppCollection): ResolvedPreset {
  const allIds = getAllRequestIds(collection.item);
  const filter: TagFilter = { include: preset.tags ?? [], exclude: preset.excludeTags ?? [] };
  const matching = hasTagFilter(filter) ? new Set(requestIdsMatching(collection.item, filter)) : null;
  let order = matching ? allIds.filter(rid => matching.has(rid)) : allIds;
  let missing = 0;
  if (preset.requestIds) {
    const existing = new Set(allIds);
    const known = preset.requestIds.filter(rid => existing.has(rid));
    missing = preset.requestIds.length - known.length;
    order = matching ? known.filter(rid => matching.has(rid)) : known;
  }
  const options: PresetRunOptions = { ...DEFAULT_PRESET_OPTIONS };
  for (const key of Object.keys(DEFAULT_PRESET_OPTIONS) as (keyof PresetRunOptions)[]) {
    const value = preset[key];
    if (value !== undefined) (options as unknown as Record<string, unknown>)[key] = value;
  }
  return { order, missing, options, tagFilter: preset.requestIds ? NO_TAG_FILTER : filter };
}

/** The collection with its presets replaced (the `apilix` key is dropped when nothing is left in it). */
export function withPresets(collection: AppCollection, presets: RunPreset[]): AppCollection {
  const { presets: _old, ...rest } = collection.apilix ?? {};
  const apilix = presets.length > 0 ? { ...rest, presets } : rest;
  const { apilix: _ext, ...withoutExt } = collection;
  return Object.keys(apilix).length > 0 ? { ...withoutExt, apilix } : withoutExt;
}
