import { isSensitiveName } from '@apilix/core/redact';
import type { AppSettings } from '../types';
import { allDescendants } from './childRequests';
import type { FlowRun, FlowStep } from './flowRun';
import { randomUUID } from './randomId';
import { encodedForms, maskDeep, SECRET_MASK } from './secretMask';
import * as StorageDriver from './storageDriver';

// The past runs of the flows, on this device only: not exported nor synced. The desktop app keeps each run in a file of its
// own, next to the list of all; a browser has little room, so it only keeps the list. Secret values are masked before
// anything is written.

export const RUNS_PER_FLOW = 20;
/** Runs of a workspace: the oldest go first. */
export const RUNS_KEPT = 400;
/** Characters of one text of a response, and of all the texts of a run. */
export const MAX_TEXT_KEPT = 20_000;
export const MAX_RUN_KEPT = 2_000_000;

export interface PastRun {
  id: string;
  flowId: string;
  startedAt: number;
  durationMs: number;
  status: 'passed' | 'failed' | 'stopped';
  message: string;
  steps: number;
}
export type KeptRun = Pick<FlowRun, 'steps' | 'failedStep'>;

export const noRuns: readonly PastRun[] = [];
const listeners = new Set<() => void>();
const lists = new Map<string, PastRun[]>();
/** One change at a time: the list is read, then written. */
let queue: Promise<unknown> = Promise.resolve();
/** When the history of a flow was last forgotten: a run that began before is not kept. */
const forgotten = new Map<string, number>();

export const historyOn = (settings: Pick<AppSettings, 'flowRunHistory'> | undefined): boolean => settings?.flowRunHistory !== false;
/** Can a past run be opened again step by step? */
export const keepsSteps = (): boolean => StorageDriver.isDesktop();

export function subscribePastRuns(cb: () => void): () => void { listeners.add(cb); return () => { listeners.delete(cb); }; }
/** Newest first; undefined until `loadPastRuns` has read them. */
export const getPastRuns = (workspaceId: string): readonly PastRun[] | undefined => lists.get(workspaceId);

const isPast = (v: unknown): v is PastRun => {
  const r = v as PastRun | null;
  return !!r && typeof r === 'object' && typeof r.id === 'string' && /^[\w-]{1,64}$/.test(r.id) && typeof r.flowId === 'string' && typeof r.message === 'string'
    && ['passed', 'failed', 'stopped'].includes(r.status) && [r.startedAt, r.durationMs, r.steps].every(Number.isFinite);
};

function inTurn<T>(act: () => Promise<T>): Promise<T> {
  const done = queue.then(act);
  queue = done.catch(() => {});
  return done;
}

async function read(workspaceId: string): Promise<PastRun[]> {
  const known = lists.get(workspaceId);
  if (known) return known;
  const stored = await StorageDriver.readFlowRuns(workspaceId);
  const list = (Array.isArray(stored) ? stored : []).filter(isPast);
  lists.set(workspaceId, list);
  for (const l of [...listeners]) l();
  return list;
}

async function write(workspaceId: string, list: PastRun[], was: readonly PastRun[]): Promise<void> {
  lists.set(workspaceId, list);
  for (const l of [...listeners]) l();
  await StorageDriver.writeFlowRuns(workspaceId, list);
  const kept = new Set(list.map(r => r.id));
  for (const r of was) if (!kept.has(r.id)) await StorageDriver.deleteFlowRun(workspaceId, r.id);
}

export const loadPastRuns = (workspaceId: string): Promise<readonly PastRun[]> => inTurn(() => read(workspaceId));

/** The steps with what is needed to show them again, their long texts cut, without the values that are secret. */
export function compactSteps(steps: readonly FlowStep[], secrets: Iterable<string>): FlowStep[] {
  const masked = new Set([...secrets].filter(Boolean).flatMap(encodedForms));
  let left = MAX_RUN_KEPT;
  const size = (v: unknown) => (v === undefined ? 0 : JSON.stringify(v).length);
  // from the last one, which tells the most when the flow failed
  const out = [...steps].reverse().map(full => {
    const { result: r, variables, ...rest } = full;
    const step: FlowStep = maskDeep(rest, masked);
    if (r) {
      const body = maskDeep(r.body ?? '', masked);
      // the values of the response a session or a token can be in
      const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k, isSensitiveName(k) || /^set-cookie2?$/i.test(k) ? SECRET_MASK : v]));
      const children = allDescendants(r).slice(0, 100).map(c => ({ name: c.name, method: c.method, result: { status: c.result.status, error: c.result.error } }));
      const result = maskDeep({
        name: r.name, method: r.method, url: r.url, resolvedUrl: r.resolvedUrl, status: r.status, statusText: r.statusText, responseTime: r.responseTime, error: r.error, requestId: r.requestId, collectionId: r.collectionId,
        skipped: r.skipped, warnings: r.warnings, testResults: r.testResults ?? [], headers,
        ...(full.type === 'script' ? { scriptLogs: r.scriptLogs?.slice(0, 100), testChildRequests: children } : {}),
      }, masked) as unknown as NonNullable<FlowStep['result']>;
      step.result = result;
      left -= size(result);
      if (left < 0) { delete result.headers; delete result.scriptLogs; delete result.testChildRequests; result.testResults = result.testResults.filter(t => !t.passed).slice(0, 20); }
      const kept = body.slice(0, Math.min(MAX_TEXT_KEPT, Math.max(0, left)));
      left -= kept.length;
      result.body = kept;
      if (kept.length < body.length) { if (kept) step.bodyCut = true; else step.bodyDropped = true; }
    }
    if (variables) {
      const values = maskDeep(variables, masked);
      left -= size(values);
      if (left >= 0) step.variables = values; else step.variablesCut = true;
    }
    return step;
  });
  return out.reverse();
}

/** Keep a run that has ended. `secrets`: the values that are not written, those of the workspace and those typed for the run. */
export function keepRun(workspaceId: string, flowId: string, run: FlowRun, secrets: Iterable<string>): Promise<void> {
  if (run.past || (run.status !== 'passed' && run.status !== 'failed' && run.status !== 'stopped')) return Promise.resolve();
  const values = [...secrets];
  const past: PastRun = {
    id: randomUUID(), flowId, startedAt: run.startedAt, durationMs: run.durationMs, status: run.status, steps: run.steps.length,
    message: maskDeep(run.message, new Set(values.filter(Boolean).flatMap(encodedForms))).slice(0, 500),
  };
  return inTurn(async () => {
    const was = await read(workspaceId);
    if ((forgotten.get(`${workspaceId} ${flowId}`) ?? 0) >= run.startedAt) return;
    if (keepsSteps()) await StorageDriver.writeFlowRun(workspaceId, past.id, { steps: compactSteps(run.steps, values), failedStep: run.failedStep });
    let own = 0;
    await write(workspaceId, [past, ...was].filter(r => r.flowId !== flowId || ++own <= RUNS_PER_FLOW).slice(0, RUNS_KEPT), was);
  });
}

/** The steps of a past run; null when they are no longer there, or cannot be read. */
export async function readPastRun(workspaceId: string, id: string): Promise<KeptRun | null> {
  const kept = await StorageDriver.readFlowRun(workspaceId, id) as KeptRun | null;
  if (!kept || typeof kept !== 'object' || !Array.isArray(kept.steps)) return null;
  const steps = kept.steps.filter(s => s && typeof s === 'object' && Number.isFinite(s.step) && typeof s.nodeId === 'string' && typeof s.type === 'string' && typeof s.label === 'string' && Array.isArray(s.path));
  return { steps, ...(Number.isFinite(kept.failedStep) ? { failedStep: kept.failedStep } : {}) };
}

export const forgetRun = (workspaceId: string, id: string): Promise<void> => inTurn(async () => { const was = await read(workspaceId); await write(workspaceId, was.filter(r => r.id !== id), was); });

/** All the runs of a flow, and the one that is going on when the flow itself is deleted. */
export function forgetRunsOf(workspaceId: string, flowId: string, running = false): Promise<void> {
  if (running) forgotten.set(`${workspaceId} ${flowId}`, Date.now());
  return inTurn(async () => { const was = await read(workspaceId); if (was.some(r => r.flowId === flowId)) await write(workspaceId, was.filter(r => r.flowId !== flowId), was); });
}

/** For tests. */
export function resetPastRuns(): void { lists.clear(); forgotten.clear(); queue = Promise.resolve(); }
