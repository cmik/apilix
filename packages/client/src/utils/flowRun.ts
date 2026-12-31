import { pauseRun, resumeRun, runFlowStream, setRunBreakpoints, stepRun, stopRun } from '../api';
import type { ConsoleEntry, FlowNodeType, RunnerIterationResult } from '../types';
import { subscribeBreakpoints } from './breakpoints';
import { allDescendants } from './childRequests';
import { consoleEntries } from './consoleEntries';
import type { DataFile } from './flowData';

// The last run of each flow, outside of the components: it goes on when the user looks at another page, and is still there
// when they come back. Kept in memory only (the responses may hold anything).

export interface FlowStep {
  step: number;
  nodeId: string;
  type: FlowNodeType;
  label: string;
  /** The loops and branches it ran in, outermost first; `step`: what started it, when others ran at the same time. */
  path: Array<{ nodeId: string; turn?: number; of?: number; branch?: number; flow?: string; /** What hangs from the Cleanup block. */ cleanup?: boolean; step?: number }>;
  out: string | null;
  ok: boolean;
  durationMs: number;
  message?: string;
  value?: { name: string; text: string };
  /** What the flow it ran gave back. */
  returned?: Array<{ name: string; text: string }>;
  rules?: Array<{ name: string; passed: boolean; error?: string | null }>;
  result?: RunnerIterationResult & { skipped?: boolean; warnings?: string[]; collectionId?: string };
  notes?: string[];
  /** Of an AI block: what it used, and what was sent, its secrets masked. */
  ai?: { model?: string; saved?: boolean; sent?: { system: string; prompt: string }; /** In full, when it holds no secret. */ answer?: string; calls: number; inputTokens: number; outputTokens: number };
  /** The variables of the flow after the step, and those it changed elsewhere: these come first. */
  variables?: StepVariable[];
  /** Some variables, or all, are not told: there are too many. */
  variablesCut?: boolean;
  /** Only the beginning of the body was kept in the history. */
  bodyCut?: boolean;
  /** The body was let go of to spare the memory (see MAX_KEPT_BODIES). */
  bodyDropped?: boolean;
}

export interface StepVariable { name: string; scope: 'flow' | 'loop' | 'environment' | 'globals' | 'collection'; /** None when it was removed. */ text?: string; change?: 'added' | 'changed' | 'removed'; was?: string }

/** Where a run is paused: before this block, for a breakpoint or after a step. */
export interface PausedAt extends Pick<FlowStep, 'nodeId' | 'type' | 'label' | 'path' | 'variables' | 'variablesCut'> { reason: 'breakpoint' | 'step' }

export interface NodeRun { state: 'running' | 'ok' | 'failed'; count: number; ms: number; status?: number; /** How many times it is being run now. */ active?: number; /** One of those that ran at the same time failed. */ failed?: boolean }

/** A row of a data file that ran. */
export interface RowRun extends Pick<FlowRun, 'steps' | 'failedStep' | 'nodes' | 'taken' | 'message' | 'durationMs'> {
  row: number;
  status: 'passed' | 'failed' | 'stopped';
  values: Array<string | null>;
  /** How many steps it had: they are let go of when the run holds too much (`cut`). */
  count: number;
  cut?: boolean;
}

/** A run with a data file. */
export interface FlowRunData {
  file: string;
  columns: string[];
  /** How many rows it runs. */
  total: number;
  /** Those that ended. */
  rows: RowRun[];
  /** Those of the file; not in the history. */
  source?: DataFile['rows'];
}

export interface FlowRun {
  status: 'running' | 'paused' | 'passed' | 'failed' | 'stopped';
  message: string;
  /** None when the user asked for the pause: it can then be anywhere. */
  at?: PausedAt;
  /** Its cleanup runs. */
  cleaning?: boolean;
  /** When the user asked to stop it. */
  stoppedAt?: number;
  runId: string | null;
  startedAt: number;
  durationMs: number;
  /** As they ended. */
  steps: FlowStep[];
  /** The step that made the flow fail. */
  failedStep?: number;
  nodes: ReadonlyMap<string, NodeRun>;
  /** The outputs the run went through: "success b1". */
  taken: ReadonlySet<string>;
  /** With a data file: `steps`, `nodes`... are those of the row that runs, or that ran last (`row`). See `shownFlowRun`. */
  data?: FlowRunData;
  row?: number;
  /** The row the user looks at. */
  chosenRow?: number;
  /** A run of the history, opened again: its id. */
  past?: string;
  /** The last run, which this one of the history hides: shown again once it is closed. */
  live?: FlowRun;
  /** Secret values it saw, those it was given and those it received: not written in the history. */
  seen?: string[];
  /** Values typed for this run that its results do not show. */
  secrets?: string[];
  /** What its AI blocks used so far, all rows included. */
  ai?: AiUse;
}
export interface AiUse { calls: number; inputTokens: number; outputTokens: number }
/** This total with the step added. */
export const withAi = (sum: AiUse | undefined, { ai }: Pick<FlowStep, 'ai'>): AiUse | undefined => (ai && ai.calls > 0 ? { calls: (sum?.calls ?? 0) + ai.calls, inputTokens: (sum?.inputTokens ?? 0) + ai.inputTokens, outputTokens: (sum?.outputTokens ?? 0) + ai.outputTokens } : sum);

/** Characters of response bodies kept for one run; the oldest go first. */
export const MAX_KEPT_BODIES = 30_000_000;

const runs = new Map<string, FlowRun>();
const listeners = new Set<() => void>();
const running = new Map<string, { stop: AbortController }>();

export const flowRunKey = (workspaceId: string, flowId: string) => `${workspaceId} ${flowId}`;
export function subscribeFlowRuns(cb: () => void): () => void { listeners.add(cb); return () => { listeners.delete(cb); }; }
export const getFlowRun = (key: string): FlowRun | undefined => runs.get(key);
export const isActive = (run: FlowRun | undefined): boolean => run?.status === 'running' || run?.status === 'paused';

const shownRuns = new WeakMap<FlowRun, FlowRun>();
/**
 * What the canvas and the steps show: of a run with a data file, the row the user chose, else the one that runs and, once it is
 * over, the first that failed or the last.
 */
export function shownFlowRun<T extends FlowRun | undefined>(run: T): T | FlowRun {
  if (!run?.data) return run;
  const was = shownRuns.get(run);
  if (was) return was;
  const { rows } = run.data;
  const row = run.chosenRow !== undefined ? rows.find(r => r.row === run.chosenRow) : isActive(run) ? undefined : rows.find(r => r.status === 'failed') ?? rows[rows.length - 1];
  const { chosenRow: _chosen, ...whole } = run;
  void _chosen;
  const view: FlowRun = row ? { ...whole, at: undefined, cleaning: undefined, row: row.row, status: row.status, message: row.message, durationMs: row.durationMs, steps: row.steps, failedStep: row.failedStep, nodes: row.nodes, taken: row.taken } : whole;
  shownRuns.set(run, view);
  return view;
}

/** Look at a row that ended; undefined: at the one that runs. */
export function chooseRow(key: string, row: number | undefined): void {
  const run = runs.get(key);
  if (run?.data && run.chosenRow !== row) put(key, { ...run, chosenRow: row });
}

function put(key: string, run: FlowRun) {
  runs.set(key, run);
  for (const l of [...listeners]) l();
}

/** Close the results; those of a past run give way to those of the last one. */
export function clearFlowRun(key: string): void {
  const live = runs.get(key)?.live;
  if (live) { put(key, live); return; }
  if (isActive(runs.get(key)) || !runs.delete(key)) return;
  for (const l of [...listeners]) l();
}

/** With those of the requests its scripts sent. */
const bodySize = (step: FlowStep) => (step.result?.body?.length ?? 0) + allDescendants(step.result).reduce((n, c) => n + (c.result.body?.length ?? 0), 0);

/** Characters kept for all the rows of a run: over them the steps of a row go, first those of the oldest that passed. */
export const MAX_KEPT_ROWS = 60_000_000;
const stepSize = (step: FlowStep) => 500 + bodySize(step) + (step.variables ?? []).reduce((n, v) => n + v.name.length + (v.text?.length ?? 0) + (v.was?.length ?? 0), 0);
const rowSizes = new WeakMap<FlowStep[], number>();
export function trimRows(rows: RowRun[], max = MAX_KEPT_ROWS): RowRun[] {
  const sizeOf = ({ steps }: RowRun) => { let size = rowSizes.get(steps); if (size === undefined) rowSizes.set(steps, size = steps.reduce((n, s) => n + stepSize(s), 0)); return size; };
  let total = rows.reduce((n, r) => n + sizeOf(r), 0);
  if (total <= max) return rows;
  const gone = new Set<number>();
  for (const r of [...rows.filter(x => x.status === 'passed'), ...rows.filter(x => x.status !== 'passed')]) {
    if (total <= max) break;
    if (r === rows[rows.length - 1]) continue;
    total -= sizeOf(r);
    gone.add(r.row);
  }
  return rows.map(r => (gone.has(r.row) && !r.cut ? { ...r, steps: [], cut: true } : r));
}

/** Show a run of the history in place of the last one; false while one is going on. */
export function showPastRun(key: string, { id, ...about }: Pick<FlowRun, 'startedAt' | 'durationMs' | 'message'> & { id: string; status: 'passed' | 'failed' | 'stopped' }, kept: Pick<FlowRun, 'steps' | 'failedStep'> & Partial<Pick<FlowRun, 'nodes' | 'taken' | 'data'>>): boolean {
  const was = runs.get(key);
  if (isActive(was)) return false;
  // what the blocks and the links show, found again from the steps when it was not kept
  let run: FlowRun = { status: 'running', message: '', runId: null, startedAt: about.startedAt, durationMs: 0, steps: [], nodes: new Map(), taken: new Set() };
  for (const step of kept.steps) run = { ...applyFlowEvent(run, 'step-end', step), steps: [] };
  put(key, { ...run, ...(kept.nodes ? { nodes: kept.nodes } : {}), ...(kept.taken ? { taken: kept.taken } : {}), live: was?.past ? was.live : was, steps: kept.steps, status: about.status, message: about.message, startedAt: about.startedAt, durationMs: about.durationMs, failedStep: kept.failedStep, past: id, ...(kept.data ? { data: kept.data } : {}) });
  return true;
}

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

/** The steps as they are read: those of a branch, or of a turn that ran with others, together under what started them. */
export function orderSteps(steps: readonly FlowStep[]): FlowStep[] {
  const keys = new Map(steps.map(s => [s, [...s.path.flatMap(p => (p.step ? [p.step, p.branch ?? p.turn ?? 0] : [])), s.step]]));
  return [...steps].sort((a, b) => {
    const [x, y] = [keys.get(a)!, keys.get(b)!];
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
    return x.length - y.length;
  });
}

/** The block of the flow on the canvas a step belongs to: for the steps of a flow it runs, the one that runs it. */
export const blockOf = (step: Pick<FlowStep, 'nodeId' | 'path'>): string => step.path.find(p => p.flow !== undefined)?.nodeId ?? step.nodeId;
/** Is it a step of a flow that the flow runs? Its blocks can have the ids of those on the canvas. */
export const isInner = (step: Pick<FlowStep, 'path'>): boolean => (step.path ?? []).some(p => p.flow !== undefined);

/** "2", "1.3": the branches a step ran in, in its own flow; '' outside of any. */
export const branchOf = (step: FlowStep): string => step.path.slice(step.path.map(p => p.flow !== undefined).lastIndexOf(true) + 1).filter(p => p.branch).map(p => p.branch).join('.');

interface FlowEnd { status: 'passed' | 'failed' | 'stopped'; message: string; durationMs: number; failedStep?: number; cleanup?: { message?: string } }
/** What the flow failed for comes first. */
const endMessage = (end: FlowEnd): string => (end.cleanup?.message && end.cleanup.message !== end.message ? [end.message, end.cleanup.message].filter(Boolean).join('. ') : end.message);
/** The row that runs, over. */
const endedRow = (run: FlowRun, status: RowRun['status'], message: string, durationMs: number, failedStep?: number): RowRun => ({
  row: run.row!, status, message, durationMs, failedStep, steps: run.steps, count: run.steps.length, nodes: run.nodes, taken: run.taken, values: run.data!.source?.[run.row! - 1] ?? [],
});

/** The row it was at when it was interrupted is not forgotten. */
const withRunningRow = (run: FlowRun, status: RowRun['status'], message: string): FlowRun => (run.data && run.row !== undefined && !run.data.rows.some(r => r.row === run.row)
  ? { ...run, data: { ...run.data, rows: [...run.data.rows, endedRow(run, status, message, 0)] } } : run);

/** A run with one more event of the server. */
export function applyFlowEvent(run: FlowRun, event: string, data: unknown): FlowRun {
  const now = { ...run, durationMs: Date.now() - run.startedAt };
  if (event === 'run-id') return { ...now, runId: (data as { runId: string }).runId };
  if (event === 'step-start') {
    if (isInner(data as FlowStep)) return now;
    if ((data as FlowStep).type === 'cleanup') now.cleaning = true;
    const { nodeId, outs } = data as FlowStep & { outs?: string[] };
    const was = run.nodes.get(nodeId);
    return { ...now, nodes: new Map(run.nodes).set(nodeId, { state: 'running', count: was?.count ?? 0, ms: was?.ms ?? 0, active: (was?.active ?? 0) + 1, ...(was?.active ? { failed: was.failed, status: was.status } : {}) }), taken: outs ? new Set([...run.taken, ...outs.map(out => `${out} ${nodeId}`)]) : run.taken };
  }
  if (event === 'step-end') {
    const step = data as FlowStep;
    const ai = withAi(run.ai, step);
    if (isInner(step)) return { ...now, ai, steps: trimBodies([...run.steps, step]) };
    const was = run.nodes.get(step.nodeId);
    const active = Math.max(0, (was?.active ?? 0) - 1);
    const failed = !step.ok || (was?.failed === true && (was.active ?? 0) > 0);
    // the status shown is that of the failure, when there was one
    const status = step.ok && failed ? was?.status : step.result?.status;
    return {
      ...now, ai,
      steps: trimBodies([...run.steps, step]),
      nodes: new Map(run.nodes).set(step.nodeId, { state: active > 0 ? 'running' : failed ? 'failed' : 'ok', active, failed, count: (was?.count ?? 0) + (step.type === 'loop' && step.out === 'done' ? 0 : 1), /* the turns of a loop, not its end */ ms: step.durationMs, ...(typeof status === 'number' && status > 0 ? { status } : {}) }),
      taken: step.out ? new Set(run.taken).add(`${step.out} ${step.nodeId}`) : run.taken,
    };
  }
  if (event === 'row-start') return { ...now, row: (data as { row: number }).row, steps: [], nodes: new Map(), taken: new Set(), failedStep: undefined, cleaning: undefined };
  if (event === 'row-end') {
    const end = data as FlowEnd & { row: number };
    return run.data ? { ...now, at: undefined, cleaning: undefined, data: { ...run.data, rows: trimRows([...run.data.rows, endedRow(run, end.status, endMessage(end), end.durationMs, end.failedStep)]) } } : now;
  }
  if (event === 'secrets') return { ...now, seen: [...(run.seen ?? []), ...(data as { values: string[] }).values] };
  if (event === 'paused') return { ...now, chosenRow: undefined, status: 'paused', at: data as PausedAt };
  if (event === 'flow-end') {
    const end = data as FlowEnd;
    const message = endMessage(end);
    return { ...now, at: undefined, cleaning: undefined, stoppedAt: undefined, failedStep: end.failedStep, status: end.status, message, durationMs: end.durationMs };
  }
  if (event === 'error') { const { error } = data as { error: string }; return { ...withRunningRow(now, 'failed', error), at: undefined, cleaning: undefined, stoppedAt: undefined, status: 'failed', message: error }; }
  return run;
}

/**
 * Run a flow; the promise ends with the run. Nothing is started when it is already running.
 * `breakpoints`: the blocks it pauses before, read again when the user changes them.
 */
export async function startFlowRun(key: string, payload: Record<string, unknown>, onConsole: (entry: ConsoleEntry) => void, { secrets = [], breakpoints, data, onEnd }: { secrets?: string[]; /** The rows the payload asks to run. */ data?: Pick<FlowRunData, 'file' | 'columns' | 'total' | 'source'>; breakpoints?: () => Record<string, string[]>; onEnd?: (run: FlowRun) => void } = {}): Promise<void> {
  if (isActive(runs.get(key))) return;
  let sent = JSON.stringify(breakpoints?.() ?? {});
  /** This run once it is over: the user can then close it, or start another one, before the connection is closed. */
  let ended: FlowRun | undefined;
  const tellBreakpoints = () => {
    const runId = ended ? null : runs.get(key)?.runId;
    const now = JSON.stringify(breakpoints?.() ?? {});
    if (!runId || now === sent) return;
    sent = now;
    setRunBreakpoints(runId, JSON.parse(now)).catch(() => { /* the run has just ended */ });
  };
  const forget = subscribeBreakpoints(tellBreakpoints);
  const mine = { stop: new AbortController() };
  const { stop } = mine;
  running.set(key, mine);
  put(key, { status: 'running', message: '', runId: null, startedAt: Date.now(), durationMs: 0, steps: [], nodes: new Map(), taken: new Set(), secrets, ...(data ? { data: { ...data, rows: [] } } : {}) });
  const end = (message: string, status: 'failed' | 'stopped' = 'failed') => {
    if (ended) return;
    const run = runs.get(key)!;
    const nodes = new Map([...run.nodes].filter(([, n]) => n.state !== 'running'));
    put(key, { ...withRunningRow({ ...run, nodes }, 'stopped', message), at: undefined, cleaning: undefined, stoppedAt: undefined, status, message, durationMs: Date.now() - run.startedAt });
    ended = runs.get(key);
  };
  try {
    await runFlowStream(breakpoints ? { ...payload, breakpoints: JSON.parse(sent) } : payload, (event, data) => {
      if (ended) return;
      put(key, applyFlowEvent(runs.get(key)!, event, data));
      if (!isActive(runs.get(key))) ended = runs.get(key);
      if (event === 'run-id') tellBreakpoints(); // changed while it was being started
      const { result } = data as FlowStep;
      if (event === 'step-end' && result) for (const entry of consoleEntries(result)) onConsole(entry);
    }, stop.signal);
    end('The connection with the local server was lost');
  } catch (e) {
    if (stop.signal.aborted) end('Stopped', 'stopped');
    else end((e as Error).message);
  } finally {
    forget();
    if (running.get(key) === mine) running.delete(key);
    onEnd?.(ended!);
  }
}

export async function pauseFlowRun(key: string): Promise<void> {
  const run = runs.get(key);
  if (run?.status !== 'running' || !run.runId) return;
  await pauseRun(run.runId);
  const now = runs.get(key)!;
  if (now.status === 'running') put(key, { ...now, status: 'paused' });
}

/** Shown as running at once: the next pause can come before the answer, and a second click would let it go too. */
async function goOn(key: string, act: (runId: string) => Promise<void>): Promise<void> {
  const run = runs.get(key);
  if (run?.status !== 'paused' || !run.runId) return;
  put(key, { ...run, status: 'running', at: undefined });
  try { await act(run.runId); } catch (e) {
    const now = runs.get(key)!;
    if (now.status === 'running' && now.runId === run.runId) put(key, { ...now, status: 'paused', at: run.at });
    throw e;
  }
}
/** To the next breakpoint, or to the end. */
export const resumeFlowRun = (key: string): Promise<void> => goOn(key, resumeRun);
/** One block, then pause again. */
export const stepFlowRun = (key: string): Promise<void> => goOn(key, stepRun);

/** Asked twice by a double click: the second one would cut the cleanup. */
const TWICE_MS = 1000;

/** Stop a run: the request being sent ends first, then its cleanup runs; asked again, it is stopped too. When the server does not answer, the connection is cut, which stops it too. */
export async function stopFlowRun(key: string): Promise<void> {
  const run = runs.get(key);
  if (!isActive(run) || Date.now() - (run!.stoppedAt ?? 0) < TWICE_MS) return;
  put(key, { ...run!, status: 'running', at: undefined, stoppedAt: Date.now() });
  try {
    if (!run!.runId) throw new Error('not started');
    await stopRun(run!.runId);
  } catch {
    running.get(key)?.stop.abort();
  }
}

/** For tests. */
export function resetFlowRuns(): void { runs.clear(); running.clear(); }
