import type { AppCollection, AppEnvironment, RunPreset, SavedRunnerRun } from '../types';
import { buildPreset, presetNameTaken, presetsOf, resolvePreset, withPresets, DEFAULT_PRESET_OPTIONS, MAX_NAME, MAX_PRESETS } from './runPresets';
import type { PresetRunOptions } from './runPresets';
import { getAllRequestIds } from './treeHelpers';

/** What a new schedule takes from a run of the Runner. */
export interface ScheduleDraft {
  name: string;
  collectionId: string;
  environmentId?: string;
  /** The preset of the collection that runs the same thing; absent when the run was every request with the default options. */
  presetId?: string;
  /** No such preset: this one, to add to the collection when the schedule is saved. */
  newPreset?: RunPreset;
  /** What the schedule will not do like the run. */
  notes: string[];
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function optionsOf(run: SavedRunnerRun): PresetRunOptions {
  const c = run.config;
  return {
    iterations: c.iterations,
    delay: c.delay,
    executeChildRequests: c.executeChildRequests,
    conditionalExecution: c.conditionalExecution,
    maxRetries: c.maxRetries ?? DEFAULT_PRESET_OPTIONS.maxRetries,
    retryDelay: c.retryDelay ?? DEFAULT_PRESET_OPTIONS.retryDelay,
    retryBackoff: c.retryBackoff ?? DEFAULT_PRESET_OPTIONS.retryBackoff,
    retryOn: c.retryOn ?? DEFAULT_PRESET_OPTIONS.retryOn,
    budgetMaxMs: c.budgetMaxMs ?? 0,
    budgetP95Ms: c.budgetP95Ms ?? 0,
  };
}

/** Same requests in the same order, same options (those of the retries only count when there are retries). */
function sameRun(a: { order: string[]; options: PresetRunOptions }, b: { order: string[]; options: PresetRunOptions }): boolean {
  const key = ({ order, options: o }: typeof a) => JSON.stringify([
    order, o.iterations, o.delay, o.executeChildRequests, o.conditionalExecution, o.budgetMaxMs, o.budgetP95Ms, o.maxRetries,
    ...(o.maxRetries > 0 ? [o.retryDelay, o.retryBackoff, o.retryOn] : []),
  ]);
  return key(a) === key(b);
}

/** The requests of a run that are still in the collection, in run order, and how many are gone. */
function requestsOf(run: SavedRunnerRun, collection: AppCollection): { order: string[]; missing: number } {
  const selected = new Set(run.config.selectedRequestIds ?? []);
  const ran = (run.config.executionOrder ?? []).filter(id => selected.has(id));
  const existing = new Set(getAllRequestIds(collection.item));
  const order = ran.filter(id => existing.has(id));
  return { order, missing: ran.length - order.length };
}

/** Why a run cannot become a schedule; null when it can. */
export function scheduleUnavailableReason(run: SavedRunnerRun, collection: AppCollection | undefined, webOnly: boolean): string | null {
  if (webOnly) return 'Schedules need the local agent or the desktop app';
  if (!collection) return 'The collection of this run no longer exists';
  if (requestsOf(run, collection).order.length === 0) return 'The requests of this run no longer exist';
  return null;
}

/** A name no other preset of the collection has: "Shop", "Shop 2"... */
export function freePresetName(collection: AppCollection, wanted: string): string {
  const presets = presetsOf(collection);
  const base = wanted.trim() || 'Schedule';
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : ` ${n}`;
    const name = base.slice(0, MAX_NAME - suffix.length).trimEnd() + suffix;
    if (!presetNameTaken(presets, name)) return name;
  }
}

/** The collection with this preset added after those it stores. */
export function addPreset(collection: AppCollection, preset: RunPreset): AppCollection {
  const stored = Array.isArray(collection.apilix?.presets) ? (collection.apilix!.presets as RunPreset[]) : [];
  return withPresets(collection, [...stored, preset]);
}

export function scheduleFromRun(run: SavedRunnerRun, collection: AppCollection, environments: AppEnvironment[], newId: () => string): ScheduleDraft {
  const notes: string[] = [];
  const { order, missing } = requestsOf(run, collection);
  const wanted = { order, options: optionsOf(run) };

  const environment = run.config.environmentId ? environments.find(e => e._id === run.config.environmentId) : undefined;
  const name = `${collection.info.name}${environment ? ` (${environment.name})` : ''}`.slice(0, MAX_NAME);

  const everything = { order: getAllRequestIds(collection.item), options: DEFAULT_PRESET_OPTIONS };
  const same = sameRun(wanted, everything) ? null : presetsOf(collection).find(p => sameRun(wanted, resolvePreset(p, collection)));
  let newPreset: RunPreset | undefined;
  if (same === undefined) {
    if (presetsOf(collection).length >= MAX_PRESETS) notes.push(`The requests and options of the run cannot be kept: the collection already has ${MAX_PRESETS} presets. Choose one of them, or every request runs.`);
    else newPreset = buildPreset(newId(), freePresetName(collection, name), collection, order, wanted.options) ?? undefined;
  }

  if (run.summary.requests > 0 && run.summary.passed + run.summary.failed === 0) notes.push('No test or assertion ran: the schedule only fails when a request gets no answer, not on a bad status code. Add a status assertion to the requests.');
  if (run.config.mockServer) notes.push('The run used the mock server. The schedule sends its requests to the real addresses.');
  if (run.iterations.some(i => Object.keys(i.dataRow ?? {}).length > 0)) notes.push('The run read its data from a file or a database. A schedule has no data: variables that came from it will be empty.');
  if (run.config.rerunOf) notes.push('This run only repeated the failed requests of another one. The schedule runs those requests only.');
  if (missing > 0) notes.push(`${plural(missing, 'request')} of the run no longer exist${missing === 1 ? 's' : ''} and will not run.`);
  if (run.config.environmentId === undefined) notes.push('This run does not say which environment it used: choose it below.');
  else if (run.config.environmentId && !environment) notes.push(`The environment of the run${run.config.environmentName ? `, "${run.config.environmentName}",` : ''} no longer exists: choose another one below.`);

  return {
    name,
    collectionId: collection._id,
    ...(environment ? { environmentId: environment._id } : {}),
    ...(same ? { presetId: same.id } : {}),
    ...(newPreset ? { newPreset } : {}),
    notes,
  };
}
