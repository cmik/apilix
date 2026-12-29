/**
 * Stand-in for packages/core/src/script-runtime.js when the flow runner is bundled for the browser (light mode): the
 * Script block runs in a Worker (see ../scriptRunner.ts), where the real script runtime is. The requests it launches
 * are sent by the page.
 */
import { runScriptInWorker, type ScriptOutcome } from '../scriptRunner';

type Scope = Record<string, string>;
type Sink = Record<'environment' | 'collectionVariables' | 'globals', Set<string>>;
interface Deps {
  collectionItems?: unknown[];
  executeRequestFn: (item: unknown, context: Record<string, unknown>) => Promise<{ testResults?: unknown[] }>;
  context: Record<string, unknown>;
  requestId?: string;
  iteration?: number;
  schemaRegistry?: unknown[];
  schemaCheck?: ((item: unknown, result: unknown) => unknown) | null;
  secretKeys?: string[];
  allowedDomains?: string[] | null;
  writtenSink?: Sink;
  maxChildDepth?: number;
  signal?: AbortSignal;
  /** Why nothing more may be sent, or null. */
  over?: () => string | null;
  flowResponses?: unknown[];
}

/** A copy of a scope without some names. */
export function without(scope: Scope, names: string[]): Scope {
  const drop = new Set(names);
  return Object.fromEntries(Object.entries(scope).filter(([k]) => !drop.has(k)));
}

export async function runScript(code: string, response: unknown, variables: Scope, deps: Deps): Promise<ScriptOutcome> {
  const { environment, collectionVariables, globals, dataRow, collVars, cookies } = deps.context;
  // Stop, or the end of the flow by another branch or by its time limit: a request the Worker sends by itself ends too
  const ended = new AbortController();
  const stop = () => ended.abort();
  if (deps.signal?.aborted) stop(); else deps.signal?.addEventListener('abort', stop);
  const watch = setInterval(() => { const why = deps.over?.(); if (why) ended.abort(why); }, 50);
  /** A request that does not match its schema fails the script that launched it, as in the real runtime. */
  const schemaTests: Array<Record<string, unknown>> = [];
  const child = async (item: unknown, asked: unknown) => {
    const why = deps.over?.();
    if (why) throw new Error(why);
    const result = await deps.executeRequestFn(item, { ...(asked as object), writtenSink: deps.writtenSink, schemaCheck: deps.schemaCheck, signal: ended.signal });
    const check = () => { try { return (deps.schemaCheck?.(item, result) ?? null) as Record<string, unknown> | null; } catch { return null; } };
    const test = check();
    if (test) {
      result.testResults = [...(result.testResults ?? []), test];
      if (test.skipped !== true) schemaTests.push({ ...test, name: `${String(test.name)} (${String((item as { name?: unknown } | null)?.name).slice(0, 80)})` });
    }
    return result;
  };
  // only what can be copied to the Worker
  const outcome = await runScriptInWorker(code, response, variables, {
    ...(code.includes('executeRequest') ? { collectionItems: deps.collectionItems ?? [] } : {}),
    schemaRegistry: deps.schemaRegistry ?? [],
    secretKeys: deps.secretKeys ?? [],
    allowedDomains: deps.allowedDomains,
    maxChildDepth: deps.maxChildDepth,
    childDepth: 0,
    requestId: deps.requestId,
    iteration: deps.iteration,
    // a script that reads no other response than the last one is not given them all
    flowResponses: code.includes('response') ? deps.flowResponses ?? [] : [],
    context: { environment, collectionVariables, globals, dataRow, collVars, cookies, mockBase: null, mongoConnections: {}, databases: [] },
  }, child, undefined, ended.signal).finally(() => { ended.abort('The script is over'); /* and the requests it did not wait for */ clearInterval(watch); deps.signal?.removeEventListener('abort', stop); });
  // a script that was cut short says nothing of these
  return { ...outcome, tests: [...outcome.tests, ...schemaTests], removed: outcome.removed ?? { environment: [], collectionVariables: [], globals: [] }, flow: outcome.flow ?? { set: {}, removed: [] } };
}

export default { runScript, without };
