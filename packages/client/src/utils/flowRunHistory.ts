import { isSecretInput } from './flowInputs';
import { isSensitiveName, redactUrlsInText } from '@apilix/core/redact';
import type { AppSettings } from '../types';
import { allDescendants } from './childRequests';
import type { FlowRun, FlowRunData, FlowStep, NodeRun, RowRun } from './flowRun';
import { rowSecrets } from './flowData';
import { randomUUID } from './randomId';
import { encodedForms, SECRET_MASK } from './secretMask';
import * as StorageDriver from './storageDriver';

// The past runs of the flows, on this device only: not exported nor synced. The desktop app keeps each run in a file of its
// own, next to the list of all; a browser has little room, so it only keeps the list. Secret values are masked before
// anything is written.

export const RUNS_PER_FLOW = 20;
/** Runs of a workspace: see `withinLimits`. */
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
  /** Of a run with a data file. */
  rows?: { total: number; failed: number };
}
export type KeptRun = Pick<FlowRun, 'steps' | 'failedStep'> & Partial<Pick<FlowRun, 'nodes' | 'taken' | 'data'>>;
/** As it is written. */
type Stored = Pick<FlowRun, 'steps' | 'failedStep'> & { nodes?: Array<[string, NodeRun]>; taken?: string[] };
type StoredRow = Stored & Pick<RowRun, 'row' | 'status' | 'message' | 'durationMs' | 'values' | 'count' | 'cut'>;
type StoredRun = Stored & { data?: Pick<FlowRunData, 'file' | 'columns' | 'total'> & { rows: StoredRow[] } };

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
    && ['passed', 'failed', 'stopped'].includes(r.status) && [r.startedAt, r.durationMs, r.steps].every(Number.isFinite)
    && (r.rows === undefined || (!!r.rows && [r.rows.total, r.rows.failed].every(Number.isFinite)));
};

function inTurn<T>(act: () => Promise<T>): Promise<T> {
  const done = queue.then(act);
  queue = done.catch(() => {});
  return done;
}

function show(workspaceId: string, list: PastRun[]): void {
  lists.set(workspaceId, list);
  for (const l of [...listeners]) l();
}

/** Read again each time: another tab can have changed it. */
async function read(workspaceId: string): Promise<PastRun[]> {
  const stored = await StorageDriver.readFlowRuns(workspaceId);
  const list = (Array.isArray(stored) ? stored : []).filter(isPast);
  show(workspaceId, list);
  return list;
}

/** False when the file of a run could not be deleted: that run stays in the list, to be deleted later. */
async function write(workspaceId: string, list: PastRun[], was: readonly PastRun[]): Promise<boolean> {
  const kept = new Set(list.map(r => r.id));
  let all = true;
  for (const r of was) if (!kept.has(r.id)) await StorageDriver.deleteFlowRun(workspaceId, r.id).catch(() => { kept.add(r.id); all = false; });
  const before = new Set(was.map(r => r.id));
  const now = [...list.filter(r => !before.has(r.id)), ...was.filter(r => kept.has(r.id))];
  await StorageDriver.writeFlowRuns(workspaceId, now);
  show(workspaceId, now);
  return all;
}

async function forget(workspaceId: string, gone: (run: PastRun) => boolean): Promise<void> {
  const was = await read(workspaceId);
  if (was.some(gone) && !await write(workspaceId, was.filter(r => !gone(r)), was)) throw new Error('A file could not be deleted');
}

if (typeof window !== 'undefined') window.addEventListener('storage', e => {
  const id = StorageDriver.flowRunsOwner(e.key);
  if (id && lists.has(id)) loadPastRuns(id).catch(() => { /* the list on the screen stays */ });
});

export const loadPastRuns = (workspaceId: string): Promise<readonly PastRun[]> => inTurn(() => read(workspaceId));

/** As a value is written in HTML or XML, and in a JSON that escapes more than it has to. */
function otherForms(value: string): string[] {
  const forms = encodedForms(value);
  if (/[&<>"']/.test(value)) {
    const html = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    for (const two of ['"', '&quot;', '&#34;']) for (const one of ["'", '&#39;', '&#039;', '&#x27;', '&apos;']) forms.push(html.replace(/"/g, two).replace(/'/g, one));
  }
  const json = JSON.stringify(value).slice(1, -1);
  const code = (c: string) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
  for (const more of [json, ...[/[^ -~]/g, /[<>&]/g, /[<>&']/g, /[<>&]|[^ -~]/g].map(set => json.replace(set, code))]) forms.push(more, more.replace(/\\u00[0-9a-f]{2}/g, c => `\\u${c.slice(2).toUpperCase()}`), more.replace(/\//g, '\\/'));
  return forms;
}

const BASE64 = /[A-Za-z0-9+/_-]{8,}={0,2}/g;
/** What base64 holds, from each place it can begin at: the characters before it can be of the same alphabet ("/files/…"). */
const decoded = (run: string): string => [0, 1, 2, 3].map(from => decodedFrom(run.slice(from))).join('\n');
function decodedFrom(run: string): string {
  const bare = run.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  try { return new TextDecoder().decode(Uint8Array.from(atob(bare.length % 4 === 1 ? bare.slice(0, -1) : bare), c => c.charCodeAt(0))); } catch { return ''; }
}

/** Hides the secret values of a run in its texts, also in what base64 holds ("Basic …"), and cuts these texts. */
export function hiding(secrets: Iterable<string>) {
  const plain = [...new Set(secrets)].filter(Boolean);
  const forms = [...new Set(plain.flatMap(otherForms))].sort((a, b) => b.length - a.length); // the longest first: it can hold a shorter one
  const inBase64 = plain.filter(v => v.length >= 4);
  const margin = 2 * (forms[0]?.length ?? 0);
  const known = new Map<string, string>(); // the variables are the same from one step to the next
  const mask = (text: string): string => {
    let out = text;
    for (const form of forms) if (out.includes(form)) out = out.split(form).join(SECRET_MASK);
    return inBase64.length === 0 ? out : out.replace(BASE64, run => { const held = decoded(run); return inBase64.some(v => held.includes(v)) ? SECRET_MASK : run; });
  };
  const text = (full: string): string => {
    if (typeof full !== 'string') return full; // the name an imported request does not have
    const short = full.length <= 500;
    const was = short ? known.get(full) : undefined;
    if (was !== undefined) return was;
    let out: string;
    // cut first, with a margin that is then removed: it can end in the middle of a secret
    if (full.length > MAX_TEXT_KEPT + margin) { out = mask(full.slice(0, MAX_TEXT_KEPT + margin)); out = out.slice(0, Math.max(0, out.length - margin)); } else out = mask(full);
    out = out.slice(0, MAX_TEXT_KEPT);
    if (short && known.size < 20_000) known.set(full, out);
    return out;
  };
  const deep = <T>(value: T, depth = 0): T => {
    if (typeof value === 'string') return text(value) as T;
    if (!value || typeof value !== 'object') return value;
    if (depth > 20) return '…' as T;
    if (Array.isArray(value)) return value.map(v => deep(v, depth + 1)) as T;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [text(k), deep(v, depth + 1)])) as T;
  };
  return { text, deep };
}

/** The steps with what is needed to show them again, their long texts cut, without the values that are secret. The ids stay as they are. */
export async function compactSteps(steps: readonly FlowStep[], secrets: Iterable<string>, room = MAX_RUN_KEPT): Promise<FlowStep[]> {
  const { text, deep } = hiding(secrets);
  let left = room;
  const size = (v: unknown) => (v === undefined ? 0 : JSON.stringify(v).length);
  const address = (url: string) => redactUrlsInText(text(url), false, true); // the secrets first: the other can cut one in two
  /** Once there is no room left, only the beginning of each text. */
  const brief = <T>(v: T): T => (left > 0 ? v : shorten(v));
  const shorten = <T>(v: T): T => (typeof v === 'string' ? v.slice(0, 200) as T : Array.isArray(v) ? v.map(shorten) as T : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x)])) as T : v);
  const compact = (full: FlowStep): FlowStep => {
    const { result: r, variables, label, message, value, returned, rules, notes, path, ai, ...rest } = full;
    const step: FlowStep = {
      ...rest, label: text(label), path: path.map(p => (p.flow === undefined ? p : { ...p, flow: text(p.flow) })),
      ...brief({ ...(message === undefined ? {} : { message: text(message) }), ...(value && { value: deep(value) }), ...(returned && { returned: deep(returned) }), ...(rules && { rules: deep(rules) }), ...(notes && { notes: deep(notes) }), ...(ai && { ai: deep(ai) }) }),
    };
    left -= size(step);
    if (r) {
      // the values of the response a session or a token can be in
      const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [text(k), isSensitiveName(k) || /^set-cookie2?$/i.test(k) ? SECRET_MASK : address(String(v))]));
      const children = allDescendants(r).slice(0, 100).map(c => ({ name: text(c.name), method: c.method, result: { status: c.result.status, error: deep(c.result.error) } }));
      const result = {
        requestId: r.requestId, collectionId: r.collectionId, protocol: r.protocol, method: r.method, status: r.status, size: r.size, responseTime: r.responseTime, skipped: r.skipped,
        name: text(r.name), url: address(r.url), resolvedUrl: r.resolvedUrl && address(r.resolvedUrl), statusText: deep(r.statusText), error: deep(r.error), warnings: deep(r.warnings), testResults: deep(r.testResults ?? []), headers,
        ...(full.type === 'script' ? { scriptLogs: r.scriptLogs?.slice(0, 100).map(l => ({ ...l, args: deep(l.args) })), testChildRequests: children } : {}),
      } as unknown as NonNullable<FlowStep['result']>;
      step.result = result;
      if (size(result) > left) { result.headers = {}; delete result.scriptLogs; delete result.testChildRequests; result.testResults = shorten(result.testResults.filter(t => !t.passed).slice(0, left > 0 ? 20 : 1)); }
      left -= size(result);
      const body = r.body ?? '';
      const kept = text(body).slice(0, Math.max(0, left));
      left -= kept.length;
      result.body = kept;
      if (body.length > MAX_TEXT_KEPT || kept.length < text(body).length) { if (kept) step.bodyCut = true; else step.bodyDropped = true; }
    }
    if (variables) {
      const values = variables.map(v => ({ ...v, ...(v.text === undefined ? {} : { text: text(v.text) }), ...(v.was === undefined ? {} : { was: text(v.was) }) }));
      const cost = size(values);
      if (cost <= left) { step.variables = values; left -= cost; } else step.variablesCut = true;
    }
    return step;
  };
  // from the last one, which tells the most when the flow failed
  const out: FlowStep[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    out.push(compact(steps[i]));
    if (out.length % 25 === 0) await new Promise(resolve => setTimeout(resolve)); // a long run does not hold the window
  }
  return out.reverse();
}

/** Characters of all the rows of a run: over them, the steps of the rows that are left are not kept. */
export const MAX_ROWS_KEPT = 6_000_000;
const MAX_CELL_KEPT = 200;

/** The rows of a run, as they are written: each without its own secret values. Those that failed get the room first. */
async function compactRows(data: FlowRunData, secrets: readonly string[]): Promise<StoredRun['data']> {
  const kept = new Map<number, StoredRow>();
  let used = 0;
  const failed = data.rows.filter(r => r.status !== 'passed');
  for (const [i, r] of [...failed, ...data.rows.filter(x => x.status === 'passed')].entries()) {
    const own = [...secrets, ...rowSecrets(data.columns, r.values)];
    const { text } = hiding(own);
    // half of the room for those that failed
    const share = Math.floor(MAX_RUN_KEPT / 2 / Math.max(1, i < failed.length ? failed.length : data.rows.length - failed.length));
    const steps = used < MAX_ROWS_KEPT && !r.cut ? await compactSteps(r.steps, own, share) : [];
    used += JSON.stringify(steps).length;
    kept.set(r.row, {
      row: r.row, status: r.status, message: text(r.message).slice(0, 500), durationMs: r.durationMs, failedStep: r.failedStep, count: r.count, steps, ...(steps.length < r.steps.length || r.cut ? { cut: true } : {}),
      values: r.values.map((v, c) => (v === null ? null : isSecretInput(data.columns[c] ?? '') ? (v && SECRET_MASK) : text(v).slice(0, MAX_CELL_KEPT))),
      ...(r.nodes.size > 0 ? { nodes: [...r.nodes], taken: [...r.taken] } : {}),
    });
    if (i % 25 === 24) await new Promise(resolve => setTimeout(resolve));
  }
  const { text } = hiding(secrets);
  return { file: text(data.file), columns: data.columns.map(text), total: data.total, rows: data.rows.map(r => kept.get(r.row)!) };
}

/** The runs that are kept: the last ones of each flow and, when there are too many in all, fewer of the flows that have the most. */
function withinLimits(runs: readonly PastRun[]): PastRun[] {
  const byFlow = new Map<string, PastRun[]>();
  for (const r of runs) { const own = byFlow.get(r.flowId) ?? []; if (own.length < RUNS_PER_FLOW) byFlow.set(r.flowId, [...own, r]); }
  let total = [...byFlow.values()].reduce((n, own) => n + own.length, 0);
  for (; total > RUNS_KEPT; total--) [...byFlow.values()].reduce((a, b) => (b.length > a.length ? b : a)).pop();
  const kept = new Set([...byFlow.values()].flat());
  return runs.filter(r => kept.has(r));
}

/** Keep a run that has ended. `secrets`: the values that are not written, those of the workspace and those typed for the run. */
export function keepRun(workspaceId: string, flowId: string, run: FlowRun, secrets: Iterable<string>): Promise<void> {
  if (run.past || (run.status !== 'passed' && run.status !== 'failed' && run.status !== 'stopped')) return Promise.resolve();
  const values = [...secrets, ...(run.seen ?? [])];
  const past: PastRun = {
    id: randomUUID(), flowId, startedAt: run.startedAt, durationMs: run.durationMs, status: run.status, steps: run.data ? run.data.rows.reduce((n, r) => n + r.count, 0) : run.steps.length,
    ...(run.data ? { rows: { total: run.data.total, failed: run.data.rows.filter(r => r.status === 'failed').length } } : {}),
    message: hiding(values).text(run.message).slice(0, 500),
  };
  return inTurn(async () => {
    const data = run.data && keepsSteps() ? await compactRows(run.data, values) : undefined;
    const steps = keepsSteps() && !data ? await compactSteps(run.steps, values) : []; // before the list is read: another tab can change it meanwhile
    const was = await read(workspaceId);
    if ((forgotten.get(`${workspaceId} ${flowId}`) ?? 0) >= run.startedAt) return;
    const stored: StoredRun = data ? { steps, data } : { steps, failedStep: run.failedStep, ...(run.nodes.size > 0 ? { nodes: [...run.nodes], taken: [...run.taken] } : {}) };
    if (keepsSteps()) await StorageDriver.writeFlowRun(workspaceId, past.id, stored);
    try { await write(workspaceId, withinLimits([past, ...was]), was); } catch (e) {
      await StorageDriver.deleteFlowRun(workspaceId, past.id).catch(() => {}); // it is in no list
      throw e;
    }
  });
}

/** The steps of a past run; null when they are no longer there, or cannot be read. */
export async function readPastRun(workspaceId: string, id: string): Promise<KeptRun | null> {
  const kept = await StorageDriver.readFlowRun(workspaceId, id) as StoredRun | null;
  if (!kept || typeof kept !== 'object' || !Array.isArray(kept.steps)) return null;
  const { data } = kept;
  if (!data || typeof data !== 'object' || !Array.isArray(data.rows) || !Array.isArray(data.columns)) return readSteps(kept);
  const rows = data.rows.filter(r => r && typeof r === 'object' && Number.isInteger(r.row) && ['passed', 'failed', 'stopped'].includes(r.status) && typeof r.message === 'string' && Number.isFinite(r.durationMs) && Array.isArray(r.values) && Array.isArray(r.steps));
  return {
    steps: [],
    data: {
      file: String(data.file), columns: data.columns.map(String), total: Number.isFinite(data.total) ? data.total : rows.length,
      rows: rows.map(r => { const s = readSteps(r); return { ...s, row: r.row, status: r.status, message: r.message, durationMs: r.durationMs, count: Number.isFinite(r.count) ? r.count : s.steps.length, ...(r.cut ? { cut: true } : {}), values: r.values.map(v => (typeof v === 'string' ? v : null)), nodes: s.nodes ?? new Map(), taken: s.taken ?? new Set() }; }),
    },
  };
}

function readSteps(kept: Stored): KeptRun {
  const steps = kept.steps.filter(s => s && typeof s === 'object' && Number.isFinite(s.step) && typeof s.nodeId === 'string' && typeof s.type === 'string' && typeof s.label === 'string' && Array.isArray(s.path));
  const nodes = Array.isArray(kept.nodes) && kept.nodes.filter(n => Array.isArray(n) && typeof n[0] === 'string' && (n[1]?.state === 'ok' || n[1]?.state === 'failed') && Number.isFinite(n[1].count) && Number.isFinite(n[1].ms));
  return {
    steps, ...(Number.isFinite(kept.failedStep) ? { failedStep: kept.failedStep } : {}),
    ...(nodes ? { nodes: new Map(nodes) } : {}), ...(Array.isArray(kept.taken) ? { taken: new Set(kept.taken.filter(t => typeof t === 'string')) } : {}),
  };
}

export const forgetRun = (workspaceId: string, id: string): Promise<void> => inTurn(() => forget(workspaceId, r => r.id === id));

/** All the runs of a flow, and the one that is going on when the flow itself is deleted. */
export function forgetRunsOf(workspaceId: string, flowId: string, running = false): Promise<void> {
  if (running) forgotten.set(`${workspaceId} ${flowId}`, Date.now());
  return inTurn(() => forget(workspaceId, r => r.flowId === flowId));
}

/** What no screen can show any more: the runs of flows that were deleted elsewhere (an agent, a sync), files that are in no list. */
export const forgetLostRuns = (workspaceId: string, flowIds: ReadonlySet<string>): Promise<void> => inTurn(async () => {
  await forget(workspaceId, r => !flowIds.has(r.flowId));
  const listed = new Set(lists.get(workspaceId)!.map(r => r.id));
  for (const id of await StorageDriver.listFlowRunFiles(workspaceId)) if (!listed.has(id)) await StorageDriver.deleteFlowRun(workspaceId, id);
});

/** For tests. */
export function resetPastRuns(): void { lists.clear(); forgotten.clear(); queue = Promise.resolve(); }
