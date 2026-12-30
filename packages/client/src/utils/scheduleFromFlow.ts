import { checkFlow, sendsRequest, subFlows } from '@apilix/core/flow-model';
import type { ApilixFlow, AppState, CookieJar } from '../types';
import { drawable } from './flowEdit';
import { isSecretInput } from './flowInputs';
import { flowCollections } from './flowPayload';
import { countScripts } from './scriptQuarantine';
import { MAX_SCHEDULES, flowInputs } from './schedules';
import type { Schedule } from './schedules';

/** A difference with a run from the editor. `input`: said until that input has a value. */
export interface FlowScheduleNote { text: string; input?: string }

/** What a new schedule takes from a flow. */
export interface FlowScheduleDraft {
  flowId: string;
  name: string;
  environmentId?: string;
  inputs?: Record<string, string>;
  notes: FlowScheduleNote[];
}

type Sources = Pick<AppState, 'collections' | 'environments' | 'flows' | 'activeEnvironmentId' | 'cookieJar'>;

const MAX_NAME = 80;

const hasCookies = (jar: CookieJar | undefined) => Object.values(jar ?? {}).some(list => Array.isArray(list) && list.some(c => c.enabled !== false && !(c.expires && Date.parse(c.expires) <= Date.now())));

/** A name no other schedule has: "Checkout", "Checkout 2"... */
function freeScheduleName(wanted: string, schedules: readonly Schedule[]): string {
  const used = new Set(schedules.map(s => s.name));
  const base = wanted.trim() || 'Schedule';
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : ` ${n}`;
    const name = base.slice(0, MAX_NAME - suffix.length).trimEnd() + suffix;
    if (!used.has(name)) return name;
  }
}

/** Why a flow cannot get a new schedule; null when it can. */
export function flowScheduleReason(flow: ApilixFlow, sources: Pick<Sources, 'collections' | 'environments' | 'flows'>, schedules: readonly Schedule[]): string | null {
  if (schedules.length >= MAX_SCHEDULES) return `A workspace holds at most ${MAX_SCHEDULES} schedules: delete one first`;
  const wrong = checkFlow(flow, sources).issues.find(i => i.level === 'error');
  return wrong ? `Correct the flow first: ${wrong.message}` : null;
}

/**
 * `last`: the values typed for the last run (without the secret ones, which are not kept). `withData`: that run read a data file.
 * `dropped`: the inputs whose value was not kept.
 */
export function scheduleFromFlow(flow: ApilixFlow, sources: Sources, schedules: readonly Schedule[], last: Record<string, string> = {}, withData = false, dropped: readonly string[] = []): FlowScheduleDraft {
  const notes: FlowScheduleNote[] = [];
  const inputs: Array<[string, string]> = [];
  for (const { name, value } of flowInputs(flow)) {
    const typed = Object.prototype.hasOwnProperty.call(last, name) ? last[name] : '';
    // the same as in the Start block: left empty, it follows the block when it changes
    if (typed !== '') { if (typed !== value) inputs.push([name, typed]); }
    else if (dropped.includes(name) || (value === '' && isSecretInput(name))) notes.push({ input: name, text: `The value of “${name}” is not kept from a run: it may be a secret. Give it below, or a {{variable}} of the environment${value === '' ? '' : '; empty, the value of the Start block is used'}.` });
    else if (value === '') notes.push({ input: name, text: `“${name}” has no value: give one below, or it will be empty.` });
  }
  if (withData) notes.push({ text: 'The last run read a data file. A schedule cannot: the flow runs once each time, with the values below.' });
  const nodes = [flow, ...subFlows(flow, sources.flows).flows].flatMap(f => drawable(f.nodes));
  if (hasCookies(sources.cookieJar) && nodes.some(n => sendsRequest(n) || n.type === 'script')) notes.push({ text: 'Apilix holds cookies. A schedule starts without them: a flow that needs a session must sign in first.' });
  if (countScripts(flowCollections(flow, sources.collections, sources.flows)) > 0) notes.push({ text: 'Some scripts of its requests wait for your review: until then the schedule runs without them, checks included.' });

  const own = drawable(flow.nodes).find(n => n.type === 'start')?.data.environmentId;
  const active = own ? undefined : sources.environments.find(e => e._id === sources.activeEnvironmentId);
  return {
    flowId: flow.id,
    name: freeScheduleName(flow.name, schedules),
    ...(active ? { environmentId: active._id } : {}),
    ...(inputs.length > 0 ? { inputs: Object.fromEntries(inputs) } : {}),
    notes,
  };
}
