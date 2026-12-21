import type { ScriptRunMessage, ExecReplyMessage } from './scriptWorker';

/**
 * Page side of the script Worker (light mode). One Worker serves the scripts one after the other or together;
 * if a script does not end within the limit, the Worker is terminated (a loop cannot freeze the page) and the
 * scripts it was running report a timeout.
 */
export const SCRIPT_TIMEOUT_MS = 30000;

export interface ScriptOutcome {
  tests: Array<Record<string, unknown>>;
  updatedVariables: Record<string, string>;
  updatedEnvMutations: Record<string, string>;
  updatedCollVarMutations: Record<string, string>;
  updatedGlobalMutations: Record<string, string>;
  consoleLogs: Array<{ level: string; args: string[] }>;
  childRequests: unknown[];
  skipRequest?: boolean;
  nextRequest?: unknown;
  nextRequestById?: unknown;
  /** Headers added by apx.request.headers.upsert() in a pre-request script. */
  headers: Record<string, string> | null;
}

/** Runs a child request for the Worker (apx.executeRequest): the engine lives on the page. */
export type ChildExecutor = (item: unknown, context: unknown) => Promise<unknown>;

type Waiter = { resolve: (o: ScriptOutcome) => void; timer: ReturnType<typeof setTimeout>; child: ChildExecutor | null };

let worker: Worker | null = null;
let nextId = 1;
const waiters = new Map<number, Waiter>();

function failOutcome(error: string): ScriptOutcome {
  return { tests: [{ name: '__ScriptError__', passed: false, error }], updatedVariables: {}, updatedEnvMutations: {}, updatedCollVarMutations: {}, updatedGlobalMutations: {}, consoleLogs: [], childRequests: [], headers: null };
}

function drop(error: string) {
  const w = worker;
  worker = null;
  w?.terminate();
  for (const [id, waiter] of waiters) { clearTimeout(waiter.timer); waiter.resolve(failOutcome(error)); waiters.delete(id); }
}

function ensureWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(new URL('./scriptWorker.ts', import.meta.url), { type: 'module' });
  w.onmessage = (event: MessageEvent) => {
    const m = event.data as { type: string; id: number; callId?: number; item?: unknown; context?: unknown; result?: ScriptOutcome; headers?: Record<string, string> | null; error?: string };
    const waiter = waiters.get(m.id);
    if (!waiter) return;
    if (m.type === 'exec') {
      const reply = (r: Omit<ExecReplyMessage, 'type' | 'callId'>) => w.postMessage({ type: 'execResult', callId: m.callId as number, ...r } satisfies ExecReplyMessage);
      if (!waiter.child) { reply({ error: 'Child requests are not available here' }); return; }
      waiter.child(m.item, m.context).then(result => reply({ result }), err => reply({ error: (err as Error).message }));
      return;
    }
    waiters.delete(m.id);
    clearTimeout(waiter.timer);
    waiter.resolve(m.error !== undefined || !m.result ? failOutcome(m.error ?? 'The script returned nothing') : { ...m.result, headers: m.headers ?? null });
  };
  w.onerror = (e) => { drop(`The script engine failed to start: ${e.message || 'unknown error'}`); };
  worker = w;
  return w;
}

export function runScriptInWorker(
  code: string,
  response: unknown,
  variables: Record<string, string>,
  deps: ScriptRunMessage['deps'],
  child: ChildExecutor | null = null,
  timeoutMs = SCRIPT_TIMEOUT_MS,
): Promise<ScriptOutcome> {
  return new Promise((resolve) => {
    let w: Worker;
    try { w = ensureWorker(); } catch (err) { resolve(failOutcome(`Scripts cannot run in this browser: ${(err as Error).message}`)); return; }
    const id = nextId++;
    // the limit is for this script alone: the others a shared Worker runs are given a fresh Worker
    const timer = setTimeout(() => drop(`Script execution timed out after ${timeoutMs} ms`), timeoutMs);
    waiters.set(id, { resolve, timer, child });
    try {
      w.postMessage({ type: 'run', id, code, response, variables, deps } satisfies ScriptRunMessage);
    } catch (err) {
      waiters.delete(id); clearTimeout(timer);
      resolve(failOutcome(`The script could not be started: ${(err as Error).message}`));
    }
  });
}
