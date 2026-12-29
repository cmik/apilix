import type { ScriptRunMessage, ExecReplyMessage } from './scriptWorker';

/**
 * Page side of the script Workers (light mode). Each script runs alone in a Worker taken from a small pool of idle
 * ones. If it does not end within the limit, that Worker is terminated (a loop cannot freeze the page) and only
 * that script reports a timeout. The limit counts the script's own time: it is paused while a child request
 * (apx.executeRequest) runs on the page.
 */
export const SCRIPT_TIMEOUT_MS = 30000;

export interface ScriptOutcome {
  tests: Array<Record<string, unknown>>;
  updatedVariables: Record<string, string>;
  updatedEnvMutations: Record<string, string>;
  updatedCollVarMutations: Record<string, string>;
  updatedGlobalMutations: Record<string, string>;
  /** Names removed from each scope with unset() or clear(). */
  removed?: { environment: string[]; collectionVariables: string[]; globals: string[] };
  /** What the Script block of a flow did to the variables of the flow. */
  flow?: { set: Record<string, string>; removed: string[] };
  consoleLogs: Array<{ level: string; args: string[] }>;
  childRequests: unknown[];
  skipRequest?: boolean;
  nextRequest?: unknown;
  nextRequestById?: unknown;
  /** Headers added by apx.request.headers.upsert() in a pre-request script. */
  headers: Record<string, string> | null;
  /** Domains the script was refused by the collection's allow list. */
  blockedHosts?: string[];
}

/** Runs a child request for the Worker (apx.executeRequest): the engine lives on the page. */
export type ChildExecutor = (item: unknown, context: unknown) => Promise<unknown>;

const MAX_IDLE = 4;
const idle: Worker[] = [];
let nextId = 1;

function failOutcome(error: string): ScriptOutcome {
  return { tests: [{ name: '__ScriptError__', passed: false, error }], updatedVariables: {}, updatedEnvMutations: {}, updatedCollVarMutations: {}, updatedGlobalMutations: {}, consoleLogs: [], childRequests: [], headers: null };
}

function acquire(): Worker {
  return idle.pop() ?? new Worker(new URL('./scriptWorker.ts', import.meta.url), { type: 'module' });
}

export function runScriptInWorker(
  code: string,
  response: unknown,
  variables: Record<string, string>,
  deps: ScriptRunMessage['deps'],
  child: ChildExecutor | null = null,
  timeoutMs = SCRIPT_TIMEOUT_MS,
  /** Stop: the script is cut short. */
  signal?: AbortSignal,
): Promise<ScriptOutcome> {
  return new Promise((resolve) => {
    const stopped = () => failOutcome(typeof signal?.reason === 'string' ? signal.reason : 'Stopped');
    if (signal?.aborted) { resolve(stopped()); return; }
    let w: Worker;
    try { w = acquire(); } catch (err) { resolve(failOutcome(`Scripts cannot run in this browser: ${(err as Error).message}`)); return; }
    const id = nextId++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    let childrenRunning = 0; // child requests the script waits for: the clock runs only when there is none
    const finish = (outcome: ScriptOutcome, reusable: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      w.onmessage = null; w.onerror = null;
      if (reusable && idle.length < MAX_IDLE) idle.push(w); else w.terminate();
      resolve(outcome);
    };
    const stop = () => finish(stopped(), false);
    signal?.addEventListener('abort', stop);
    let used = 0; // script time spent before the last child request started
    let startedAt = Date.now();
    const arm = () => { clearTimeout(timer); startedAt = Date.now(); timer = setTimeout(() => finish(failOutcome(`Script execution timed out after ${timeoutMs} ms`), false), Math.max(1, timeoutMs - used)); };
    w.onmessage = (event: MessageEvent) => {
      const m = event.data as { type: string; id: number; callId?: number; item?: unknown; context?: unknown; result?: ScriptOutcome; headers?: Record<string, string> | null; error?: string };
      if (m.id !== id || done) return;
      if (m.type === 'exec') {
        const reply = (r: Omit<ExecReplyMessage, 'type' | 'callId'>) => { if (!done) { w.postMessage({ type: 'execResult', callId: m.callId as number, ...r } satisfies ExecReplyMessage); childrenRunning--; if (childrenRunning === 0) arm(); } };
        childrenRunning++;
        if (!child) { reply({ error: 'Child requests are not available here' }); return; }
        if (childrenRunning === 1) { used += Date.now() - startedAt; clearTimeout(timer); } // the child request is not this script's time
        child(m.item, m.context).then(result => reply({ result }), err => reply({ error: (err as Error).message }));
        return;
      }
      // a Worker whose script left child requests unanswered is dropped: their late answer or rejection is not the next script's
      finish(m.error !== undefined || !m.result ? failOutcome(m.error ?? 'The script returned nothing') : { ...m.result, headers: m.headers ?? null }, childrenRunning === 0);
    };
    w.onerror = (e) => finish(failOutcome(`The script engine failed: ${e.message || 'unknown error'}`), false);
    arm();
    try {
      w.postMessage({ type: 'run', id, code, response, variables, deps } satisfies ScriptRunMessage);
    } catch (err) {
      finish(failOutcome(`The script could not be started: ${(err as Error).message}`), false);
    }
  });
}
