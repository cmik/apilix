import { pauseRun, resumeRun, runFlowStream, stopRun } from '../api';
import type { ApilixFlow, AppEnvironment, AppSettings, AppState, ConsoleEntry, FlowNodeType, RunnerIterationResult } from '../types';
import { allDescendants } from './childRequests';
import { consoleEntries } from './consoleEntries';
import { allowedDomainsFor } from './domains';
import { drawable } from './flowEdit';
import { scriptSecretKeys } from './scriptSecrets';

// The last run of each flow, outside of the components: it goes on when the user looks at another page, and is still there
// when they come back. Kept in memory only (the responses may hold anything).

export interface FlowStep {
  step: number;
  nodeId: string;
  type: FlowNodeType;
  label: string;
  loops: Array<{ nodeId: string; turn: number; of: number }>;
  out: string | null;
  ok: boolean;
  durationMs: number;
  message?: string;
  value?: { name: string; text: string };
  rules?: Array<{ name: string; passed: boolean; error?: string | null }>;
  result?: RunnerIterationResult & { skipped?: boolean; warnings?: string[]; collectionId?: string };
  notes?: string[];
  /** The body was let go of to spare the memory (see MAX_KEPT_BODIES). */
  bodyDropped?: boolean;
}

export interface NodeRun { state: 'running' | 'ok' | 'failed'; count: number; ms: number; status?: number }

export interface FlowRun {
  status: 'running' | 'paused' | 'passed' | 'failed' | 'stopped';
  message: string;
  runId: string | null;
  startedAt: number;
  durationMs: number;
  steps: FlowStep[];
  nodes: ReadonlyMap<string, NodeRun>;
  /** The outputs the run went through: "success b1". */
  taken: ReadonlySet<string>;
}

/** Characters of response bodies kept for one run; the oldest go first. */
export const MAX_KEPT_BODIES = 30_000_000;

const runs = new Map<string, FlowRun>();
const listeners = new Set<() => void>();
const running = new Map<string, { stop: AbortController }>();

export const flowRunKey = (workspaceId: string, flowId: string) => `${workspaceId} ${flowId}`;
export function subscribeFlowRuns(cb: () => void): () => void { listeners.add(cb); return () => { listeners.delete(cb); }; }
export const getFlowRun = (key: string): FlowRun | undefined => runs.get(key);
export const isActive = (run: FlowRun | undefined): boolean => run?.status === 'running' || run?.status === 'paused';

function put(key: string, run: FlowRun) {
  runs.set(key, run);
  for (const l of [...listeners]) l();
}

export function clearFlowRun(key: string): void {
  if (isActive(runs.get(key)) || !runs.delete(key)) return;
  for (const l of [...listeners]) l();
}

export type FlowRunSources = Pick<AppState, 'collections' | 'environments' | 'activeEnvironmentId' | 'globalVariables' | 'globalVariableMeta' | 'collectionVariables' | 'cookieJar' | 'databases' | 'responseSchemas' | 'schemaRunMode'> & { settings?: AppSettings };

/** The environment a flow runs with: the one of its Start block, else the active one. */
export function flowEnvironment(flow: ApilixFlow, sources: Pick<AppState, 'environments' | 'activeEnvironmentId'>): AppEnvironment | undefined {
  const chosen = drawable(flow.nodes).find(n => n.type === 'start')?.data.environmentId;
  return sources.environments.find(e => e._id === (chosen || sources.activeEnvironmentId));
}

/** The collections a flow uses, in the order of the workspace. */
export function flowCollections(flow: ApilixFlow, collections: AppState['collections']): AppState['collections'] {
  const used = new Set(drawable(flow.nodes).filter(n => n.type === 'request').map(n => n.data.collectionId));
  return collections.filter(c => used.has(c._id));
}

/** What the server needs to run a flow: only the collections it uses, with the protections set for each. */
export function buildFlowPayload(flow: ApilixFlow, sources: FlowRunSources, inputs: Record<string, string> = {}): Record<string, unknown> {
  const environment = flowEnvironment(flow, sources);
  const collections = flowCollections(flow, sources.collections);
  const vars: Record<string, string> = {};
  for (const row of environment?.values ?? []) if (row.enabled) vars[row.key] = row.value;
  return {
    flow,
    collections,
    // only for the check that the environment of the Start block is still there
    environments: sources.environments.map(e => ({ _id: e._id })),
    environment: vars,
    globals: sources.globalVariables,
    collectionVariables: Object.fromEntries(collections.map(c => [c._id, sources.collectionVariables[c._id] ?? {}])),
    inputs,
    cookies: sources.cookieJar,
    databases: sources.databases ?? [],
    schemas: sources.responseSchemas,
    schemaMode: sources.schemaRunMode,
    secretKeys: Object.fromEntries(collections.map(c => [c._id, scriptSecretKeys(sources, c._id, environment, c.variable)])),
    allowedDomains: Object.fromEntries(collections.map(c => [c._id, allowedDomainsFor(sources.settings, c._id) ?? null])),
  };
}

/** With those of the requests its scripts sent. */
const bodySize = (step: FlowStep) => (step.result?.body?.length ?? 0) + allDescendants(step.result).reduce((n, c) => n + (c.result.body?.length ?? 0), 0);

/** Let go of the oldest bodies when the run holds too many. */
export function trimBodies(steps: FlowStep[], max = MAX_KEPT_BODIES): FlowStep[] {
  const sizes = steps.map(bodySize);
  let total = sizes.reduce((n, s) => n + s, 0);
  if (total <= max) return steps;
  return steps.map((s, i) => {
    if (total <= max || i === steps.length - 1 || sizes[i] === 0) return s;
    total -= sizes[i];
    return { ...s, bodyDropped: true, result: { ...s.result!, body: '', preChildRequests: [], testChildRequests: [] } };
  });
}

/** A run with one more event of the server. */
export function applyFlowEvent(run: FlowRun, event: string, data: unknown): FlowRun {
  const now = { ...run, durationMs: Date.now() - run.startedAt };
  if (event === 'run-id') return { ...now, runId: (data as { runId: string }).runId };
  if (event === 'step-start') {
    const { nodeId } = data as FlowStep;
    const was = run.nodes.get(nodeId);
    return { ...now, nodes: new Map(run.nodes).set(nodeId, { state: 'running', count: was?.count ?? 0, ms: was?.ms ?? 0 }) };
  }
  if (event === 'step-end') {
    const step = data as FlowStep;
    const was = run.nodes.get(step.nodeId);
    return {
      ...now,
      steps: trimBodies([...run.steps, step]),
      nodes: new Map(run.nodes).set(step.nodeId, { state: step.ok ? 'ok' : 'failed', count: (was?.count ?? 0) + (step.type === 'loop' && step.out === 'done' ? 0 : 1), /* the turns of a loop, not its end */ ms: step.durationMs, ...(typeof step.result?.status === 'number' && step.result.status > 0 ? { status: step.result.status } : {}) }),
      taken: step.out ? new Set(run.taken).add(`${step.out} ${step.nodeId}`) : run.taken,
    };
  }
  if (event === 'flow-end') {
    const end = data as { status: 'passed' | 'failed' | 'stopped'; message: string; durationMs: number };
    return { ...now, status: end.status, message: end.message, durationMs: end.durationMs };
  }
  if (event === 'error') return { ...now, status: 'failed', message: (data as { error: string }).error };
  return run;
}

/** Run a flow; the promise ends with the run. Nothing is started when it is already running. */
export async function startFlowRun(key: string, payload: Record<string, unknown>, onConsole: (entry: ConsoleEntry) => void): Promise<void> {
  if (isActive(runs.get(key))) return;
  const stop = new AbortController();
  running.set(key, { stop });
  put(key, { status: 'running', message: '', runId: null, startedAt: Date.now(), durationMs: 0, steps: [], nodes: new Map(), taken: new Set() });
  const end = (message: string, status: 'failed' | 'stopped' = 'failed') => {
    const run = runs.get(key)!;
    put(key, { ...run, status, message, durationMs: Date.now() - run.startedAt, nodes: new Map([...run.nodes].filter(([, n]) => n.state !== 'running')) });
  };
  try {
    await runFlowStream(payload, (event, data) => {
      put(key, applyFlowEvent(runs.get(key)!, event, data));
      const { result } = data as FlowStep;
      if (event === 'step-end' && result) for (const entry of consoleEntries(result)) onConsole(entry);
    }, stop.signal);
    if (isActive(runs.get(key))) end('The connection with the local server was lost');
  } catch (e) {
    if (stop.signal.aborted) end('Stopped', 'stopped');
    else end((e as Error).message);
  } finally {
    running.delete(key);
  }
}

export async function pauseFlowRun(key: string): Promise<void> {
  const run = runs.get(key);
  if (run?.status !== 'running' || !run.runId) return;
  await pauseRun(run.runId);
  const now = runs.get(key)!;
  if (now.status === 'running') put(key, { ...now, status: 'paused' });
}

export async function resumeFlowRun(key: string): Promise<void> {
  const run = runs.get(key);
  if (run?.status !== 'paused' || !run.runId) return;
  await resumeRun(run.runId);
  const now = runs.get(key)!;
  if (now.status === 'paused') put(key, { ...now, status: 'running' });
}

/** Stop a run: the request being sent ends first. When the server does not answer, the connection is cut, which stops it too. */
export async function stopFlowRun(key: string): Promise<void> {
  const run = runs.get(key);
  if (!isActive(run)) return;
  try {
    if (!run!.runId) throw new Error('not started');
    await stopRun(run!.runId);
  } catch {
    running.get(key)?.stop.abort();
  }
}

/** For tests. */
export function resetFlowRuns(): void { runs.clear(); running.clear(); }
