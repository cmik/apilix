import './shims/globals'; // Buffer and process for the runner's CSV reader and schema guard: a page has neither
import type { RunPayload, RunStreamCallbacks } from '../api';
import { stopFlow } from '@apilix/core/flow-model';
import { setRunSignal } from './shims/requestEngine';

/**
 * The Runner of the light mode: the real collection runner of @apilix/core (iterations, data rows, retries,
 * setNextRequest, bail, budgets, schema checks), bundled for the browser and fed by the browser engine
 * (see shims/requestEngine.ts). It sends the same events as the server's /run, so the Runner panel is unchanged.
 */
interface RunState { paused: boolean; stopped: boolean; /** Of a flow: its cleanup is stopped too. */ cut?: boolean; cleaning?: boolean; /** Of a flow only, as `breakpoints`. */ step?: string | null; breakpoints?: unknown }
const runStates = new Map<string, RunState>();
const runAborts = new Map<string, AbortController>();
/** For the cleanup of a flow, which a first stop leaves alone. */
const cleanupAborts = new Map<string, AbortController>();

export function pauseWebRun(runId: string) { const s = runStates.get(runId); if (s) s.paused = true; }
export function resumeWebRun(runId: string) { const s = runStates.get(runId); if (s) { s.paused = false; s.step = null; } }
/** Of a flow: one block, then pause again. */
export function stepWebRun(runId: string) { const s = runStates.get(runId); if (s) { s.step = 'asked'; s.paused = false; } }
export function setWebBreakpoints(runId: string, breakpoints: Record<string, string[]>) { const s = runStates.get(runId); if (s) s.breakpoints = breakpoints; }
export function stopWebRun(runId: string) { const s = runStates.get(runId); if (s) stopFlow(s); runAborts.get(runId)?.abort(); if (s?.cut) cleanupAborts.get(runId)?.abort(); }

/** Gives control back to the page when the flow kept it for more than a few ms: blocks that send nothing never do. */
function breather(): () => Promise<void> | undefined {
  let last = performance.now();
  return () => {
    if (performance.now() - last < 10) return undefined;
    // not a timer: those of a hidden tab wait for a second
    return new Promise<void>(resolve => { const { port1, port2 } = new MessageChannel(); port1.onmessage = () => { port1.close(); last = performance.now(); resolve(); }; port2.postMessage(0); });
  };
}

/**
 * A flow in the browser, with the flow runner of @apilix/core. Same events as the server's /flow/run. They are handed over
 * together, a few times per frame: blocks that send nothing follow each other faster than the page can draw.
 */
export async function runFlowInBrowser(payload: Record<string, unknown>, onEvent: (event: string, data: unknown) => void, cancel?: AbortSignal): Promise<void> {
  const { prepareFlowRun, executePreparedFlowRun } = await import('@apilix/core/flow-runner');
  const { data } = payload;
  const rows = data === undefined ? null : await import('@apilix/core/flow-data-runner');
  if (rows) (await import('@apilix/core/flow-data')).checkFlowData(data);
  const prepared = prepareFlowRun({ ...payload, databases: [], mongoConnections: {}, aiUnavailable: 'The web version cannot call it without the local agent: use a saved answer' });
  const { runId } = prepared;
  runStates.set(runId, { paused: false, stopped: false, step: null, breakpoints: payload.breakpoints });
  runAborts.set(runId, new AbortController());
  cleanupAborts.set(runId, new AbortController());
  const stop = () => stopWebRun(runId);
  if (cancel?.aborted) stop(); else cancel?.addEventListener('abort', stop);
  let waiting: Array<[string, unknown]> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => { clearTimeout(timer); timer = undefined; const now = waiting; waiting = []; for (const [event, data] of now) onEvent(event, data); };
  try {
    const options = {
      runState: runStates.get(runId), collectSteps: false, tellVariables: true, breathe: breather(), signal: runAborts.get(runId)!.signal, cutSignal: cleanupAborts.get(runId)!.signal,
      onEvent: (event: string, data: unknown) => { waiting.push([event, data]); timer ??= setTimeout(flush, 8); },
    };
    if (rows) await rows.executeFlowDataRun(prepared, data as Parameters<typeof rows.executeFlowDataRun>[1], { ...options, only: payload.only, bail: payload.bail === true });
    else await executePreparedFlowRun(prepared, options);
  } catch (err) {
    waiting.push(['error', { error: err instanceof Error ? err.message : String(err) }]);
  } finally {
    flush();
    cancel?.removeEventListener('abort', stop);
    runAborts.delete(runId);
    cleanupAborts.delete(runId);
    runStates.delete(runId);
  }
}

export function dispatchRunEvent(callbacks: RunStreamCallbacks, event: string, parsed: any) {
  switch (event) {
    case 'run-id': callbacks.onRunId?.(parsed.runId); break;
    case 'dataset': callbacks.onDataset?.(parsed); break;
    case 'iteration-start': callbacks.onIterationStart?.(parsed); break;
    case 'result': callbacks.onResult?.(parsed); break;
    case 'iteration-end': callbacks.onIterationEnd?.(parsed); break;
    case 'error': callbacks.onError?.(parsed.error); break;
    case 'next-request': callbacks.onNextRequest?.(parsed); break;
    case 'conditional-flow': callbacks.onConditionalFlow?.(parsed); break;
    case 'stopped': callbacks.onStopped?.(); break;
    case 'done': callbacks.onDone?.(); break;
  }
}

export async function runCollectionInBrowser(payload: RunPayload, dataFile: File | undefined, callbacks: RunStreamCallbacks): Promise<void> {
  if ((payload as { dataSource?: unknown }).dataSource) throw new Error('A database data source is not available in the web version. Use a CSV or JSON file.');
  // the same checks as POST /api/run
  const p = payload as unknown as Record<string, unknown>;
  if (p.allCollectionItems !== undefined && !Array.isArray(p.allCollectionItems)) throw new Error('allCollectionItems must be an array');
  if (p.schemaMode !== undefined && !['off', 'warn', 'strict'].includes(p.schemaMode as string)) throw new Error("schemaMode must be 'off', 'warn' or 'strict'");
  if (p.schemas !== undefined && !Array.isArray(p.schemas)) throw new Error('schemas must be an array');
  if (p.links !== undefined && (typeof p.links !== 'object' || p.links === null || Array.isArray(p.links))) throw new Error('links must be an object keyed by request id');
  const { prepareCollectionRun, executePreparedCollectionRun } = await import('@apilix/core/collection-runner');
  let csvText: string | null = null;
  let jsonRows: unknown[] | null = null;
  if (dataFile) {
    const content = (await dataFile.text()).trim();
    if (content.startsWith('[')) {
      const parsed = JSON.parse(content);
      if (!Array.isArray(parsed)) throw new Error('JSON data file must be an array');
      jsonRows = parsed;
    } else csvText = content;
  }
  // the browser has no databases to give the scripts or the requests
  const prepared = prepareCollectionRun({ ...payload, mongoConnections: {}, databases: [] } as never, { csvText, jsonRows } as never);
  if (prepared.requests.length === 0) { callbacks.onDone?.(); return; }
  const runState: RunState = { paused: false, stopped: false };
  runStates.set(prepared.runId, runState);
  const abort = new AbortController();
  runAborts.set(prepared.runId, abort);
  setRunSignal(abort.signal);
  try {
    await executePreparedCollectionRun(prepared, {
      runState,
      onEvent: (event: string, data: unknown) => dispatchRunEvent(callbacks, event, data),
      collectIterations: false,
      collectResults: false,
    } as never);
  } catch (err) {
    // like the server: a failure after the start reaches the Runner as an error event
    callbacks.onError?.(err instanceof Error ? err.message : String(err));
  } finally {
    setRunSignal(undefined);
    runAborts.delete(prepared.runId);
    runStates.delete(prepared.runId);
  }
}
