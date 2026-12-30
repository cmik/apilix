import type { AppCollection, AppEnvironment, CookieJar, RunPreset, SavedRunnerRun } from '../types';
import { buildPreset, presetNameTaken, presetsOf, resolvePreset, withPresets, DEFAULT_PRESET_OPTIONS, MAX_NAME, MAX_PRESETS } from './runPresets';
import type { PresetRunOptions } from './runPresets';
import { getAllRequestIds } from './treeHelpers';
import { listRequestChoices } from './schedulePresetDraft';
import { allDescendants } from './childRequests';

/** A difference with the run. `about`: the choice of the form it depends on; it no longer holds when that one is changed. */
export interface ScheduleNote { text: string; about?: 'requests' | 'environment' }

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
  notes: ScheduleNote[];
}

const some = (names: string[]) => names.slice(0, 3).join(', ') + (names.length > 3 ? '…' : '');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

const hasData = (run: SavedRunnerRun) => run.iterations.some(i => Object.keys(i.dataRow ?? {}).length > 0);

/** The options the run really had: the core caps the delays, which a preset would refuse. */
function optionsOf(run: SavedRunnerRun): PresetRunOptions {
  const c = run.config;
  return {
    // one iteration per row of data, or the failed ones of another run: the count of the config was not used
    iterations: hasData(run) || c.rerunOf ? 1 : c.iterations,
    delay: Math.min(5000, Math.max(0, c.delay)),
    executeChildRequests: c.executeChildRequests,
    conditionalExecution: c.conditionalExecution,
    maxRetries: c.maxRetries ?? DEFAULT_PRESET_OPTIONS.maxRetries,
    retryDelay: Math.min(30000, Math.max(0, c.retryDelay ?? DEFAULT_PRESET_OPTIONS.retryDelay)),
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

/** The preset that runs the same thing. One the user did not pick must also do nothing more: no stop at the first failure, no tags. */
function presetOf(run: SavedRunnerRun, collection: AppCollection, wanted: Parameters<typeof sameRun>[0]): RunPreset | undefined {
  const same = presetsOf(collection).filter(p => sameRun(wanted, resolvePreset(p, collection)));
  return same.find(p => p.id === run.config.presetId) ?? same.find(p => !p.bail && !p.tags && !p.excludeTags);
}

/** Requests sent because a script jumps to them, without being selected. */
function jumpedTo(run: SavedRunnerRun): string[] {
  const selected = new Set(run.config.selectedRequestIds ?? []);
  const names = run.iterations.flatMap(i => i.results).filter(r => r.requestId && !selected.has(r.requestId)).map(r => r.name);
  return [...new Set(names)];
}

/**
 * Requests between a jump and its target: the schedule goes straight to the target. The Runner runs every request
 * selected, each with those it jumps to, so it does not show in the results of the run.
 */
function jumpedOver(run: SavedRunnerRun, collection: AppCollection, order: string[]): string[] {
  const names = new Map(listRequestChoices(collection.item).map(r => [r.id, r.name]));
  const list = order.map(id => names.get(id) ?? '');
  const over = new Set<string>();
  for (const jump of run.iterations.flatMap(i => i.jumps ?? [])) {
    const from = list.indexOf(jump.afterName);
    const to = jump.via === 'id' ? order.indexOf(jump.targetId ?? '') : list.indexOf(jump.to, from + 1);
    if (from >= 0) for (const name of list.slice(from + 1, Math.max(to, 0))) over.add(name);
  }
  return [...over];
}

/** Tests and assertions of the requests; the time budget is not one of them. */
function hadTests(run: SavedRunnerRun): boolean {
  const own = (tests: Array<{ passed: boolean | null; budget?: boolean }> = []) => tests.some(t => t.passed !== null && !t.budget);
  return run.iterations.some(i => i.results.some(r => own(r.testResults) || allDescendants(r).some(c => own(c.result.testResults))));
}

/** The app holds cookies for a server the run called. */
function hadCookies(run: SavedRunnerRun, jar: CookieJar): boolean {
  const domains = Object.keys(jar).filter(d => jar[d].some(c => c.enabled !== false && !(c.expires && Date.parse(c.expires) <= Date.now()))).map(d => d.replace(/^\./, '').toLowerCase());
  return domains.length > 0 && run.iterations.some(i => i.results.some(r => {
    let host: string;
    try { host = new URL(r.resolvedUrl ?? r.url).hostname; } catch { return false; }
    return domains.some(d => host === d || host.endsWith(`.${d}`));
  }));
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

export function scheduleFromRun(run: SavedRunnerRun, collection: AppCollection, environments: AppEnvironment[], newId: () => string, cookies: CookieJar = {}): ScheduleDraft {
  const notes: ScheduleNote[] = [];
  const note = (text: string, about?: ScheduleNote['about']) => { notes.push({ text, ...(about ? { about } : {}) }); };
  const { order, missing } = requestsOf(run, collection);
  const wanted = { order, options: optionsOf(run) };

  const environment = run.config.environmentId ? environments.find(e => e._id === run.config.environmentId) : undefined;
  const name = `${collection.info.name}${environment ? ` (${environment.name})` : ''}`.slice(0, MAX_NAME);

  const everything = { order: getAllRequestIds(collection.item), options: DEFAULT_PRESET_OPTIONS };
  // no preset is needed for every request with the default options, unless the run came from one
  const found = presetOf(run, collection, wanted);
  const isDefault = sameRun(wanted, everything);
  const same = isDefault && found?.id !== run.config.presetId ? undefined : found;
  let newPreset: RunPreset | undefined;
  let kept = true;
  if (!same && !isDefault) {
    kept = presetsOf(collection).length < MAX_PRESETS;
    if (!kept) note(`The requests and options of the run cannot be kept: the collection already has ${MAX_PRESETS} presets. Choose one of them, or every request runs.`, 'requests');
    else newPreset = buildPreset(newId(), freePresetName(collection, name), collection, order, wanted.options) ?? undefined;
  }

  if (run.summary.requests > run.summary.errors && !hadTests(run)) note('No test or assertion ran: a bad status code alone does not make the schedule fail. Add a status assertion to the requests.');
  if (run.config.mockServer) note('The run used the mock server. The schedule sends its requests to the real addresses.');
  if (hasData(run)) note('The run read its data from a file or a database. A schedule has no data: variables that came from it will be empty.');
  if (hadCookies(run, cookies)) note('Apilix holds cookies for the servers of this run. A schedule starts without them: requests that need a session must sign in first.');
  if (kept) {
    if (run.config.rerunOf) note('This run only repeated the failed requests of another one. The schedule runs those requests only.', 'requests');
    const jumped = jumpedTo(run);
    if (jumped.length > 0) note(`Scripts of the run jumped to requests that were not selected (${some(jumped)}). The schedule stops there: select them in the Runner too, and run again.`, 'requests');
    const over = jumpedOver(run, collection, order);
    if (over.length > 0) note(`Scripts of the run jump over some requests (${some(over)}): the Runner also runs those, the schedule does not. Schedule them on their own to watch them.`, 'requests');
    if (missing > 0) note(`${plural(missing, 'request')} of the run no longer exist${missing === 1 ? 's' : ''} and will not run.`, 'requests');
  }
  if (run.config.environmentId === undefined) note('This run does not say which environment it used: choose it below.', 'environment');
  else if (run.config.environmentId && !environment) note(`The environment of the run${run.config.environmentName ? `, "${run.config.environmentName}",` : ''} no longer exists: choose another one below.`, 'environment');

  return {
    name,
    collectionId: collection._id,
    ...(environment ? { environmentId: environment._id } : {}),
    ...(same ? { presetId: same.id } : {}),
    ...(newPreset ? { newPreset } : {}),
    notes,
  };
}
