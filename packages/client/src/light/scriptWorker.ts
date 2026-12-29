import './shims/globals'; // must stay first: the Node globals script-runtime expects
import { runScript } from '@apilix/core/script-runtime';
import { lockDownWorker } from './lockdown';

lockDownWorker(); // after the runtime is loaded: the Worker has nothing but postMessage to talk to the page

/**
 * Worker of the light mode: runs one pre-request or test script with the real script runtime (the `apx` / `pm` API
 * is the one of the desktop app). The page cannot be reached from here; a script that never ends is stopped by
 * the page, which terminates this Worker.
 */
export interface ScriptRunMessage {
  type: 'run';
  id: number;
  code: string;
  response: unknown;
  variables: Record<string, string>;
  deps: {
    collectionItems?: unknown[];
    schemaRegistry?: unknown[];
    childDepth?: number;
    maxChildDepth?: number;
    context: Record<string, unknown>;
    requestId?: string;
    iteration?: number;
    secretKeys?: string[];
    allowedDomains?: string[] | null;
    /** For the Script block of a flow: `[{ id, label, response }]`. */
    flowResponses?: unknown[];
  };
}
export interface ExecReplyMessage { type: 'execResult'; callId: number; result?: unknown; error?: string }

// A Worker runs one script at a time (see scriptRunner): a rejection nobody handles is that script's
const unhandled: string[] = [];
(self as unknown as Record<string, unknown>).__apilixUnhandled = (reason: unknown) => {
  const text = reason && typeof reason === 'object' && typeof (reason as Error).message === 'string' ? (reason as Error).message : String(reason);
  const message = `Unhandled promise rejection: ${text}`;
  if (!unhandled.includes(message)) unhandled.push(message);
};

const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let nextCallId = 1;

self.onmessage = async (event: MessageEvent<ScriptRunMessage | ExecReplyMessage>) => {
  const msg = event.data;
  if (msg.type === 'execResult') {
    const call = pending.get(msg.callId);
    if (!call) return;
    pending.delete(msg.callId);
    if (msg.error !== undefined) call.reject(new Error(msg.error)); else call.resolve(msg.result);
    return;
  }
  const deps = {
    ...msg.deps,
    // a child request (apx.executeRequest) is sent by the page, which owns the engine
    executeRequestFn: (item: unknown, context: unknown) => new Promise((resolve, reject) => {
      const callId = nextCallId++;
      pending.set(callId, { resolve, reject });
      self.postMessage({ type: 'exec', id: msg.id, callId, item, context });
    }),
  };
  unhandled.length = 0;
  try {
    const result = await runScript(msg.code, msg.response, msg.variables, deps);
    // the browser reports a rejection nobody handles a little after the script ends
    await new Promise(resolve => setTimeout(resolve, 20));
    for (const error of unhandled) {
      if (!(result.tests as Array<{ name?: string; error?: string }>).some(t => t.name === '__ScriptError__' && t.error === error)) result.tests.push({ name: '__ScriptError__', passed: false, error });
    }
    self.postMessage({ type: 'result', id: msg.id, result, headers: (deps.context as { headers?: unknown }).headers ?? null });
  } catch (err) {
    self.postMessage({ type: 'result', id: msg.id, error: (err as Error).message });
  }
};
