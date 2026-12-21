import './shims/globals'; // must stay first: the Node globals script-runtime expects
import { runScript } from '@apilix/core/script-runtime';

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
  };
}
export interface ExecReplyMessage { type: 'execResult'; callId: number; result?: unknown; error?: string }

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
  try {
    const result = await runScript(msg.code, msg.response, msg.variables, deps, undefined);
    self.postMessage({ type: 'result', id: msg.id, result, headers: (deps.context as { headers?: unknown }).headers ?? null });
  } catch (err) {
    self.postMessage({ type: 'result', id: msg.id, error: (err as Error).message });
  }
};
