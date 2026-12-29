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
  const child = async (item: unknown, asked: unknown) => {
    const why = deps.over?.();
    if (why) throw new Error(why);
    const result = await deps.executeRequestFn(item, { ...(asked as object), writtenSink: deps.writtenSink, schemaCheck: deps.schemaCheck, signal: deps.signal });
    let test: unknown = null;
    try { test = deps.schemaCheck?.(item, result) ?? null; } catch { /* no check */ }
    if (test) result.testResults = [...(result.testResults ?? []), test];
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
  }, child, undefined, deps.signal);
  // a script that was cut short says nothing of these
  return { ...outcome, removed: outcome.removed ?? { environment: [], collectionVariables: [], globals: [] }, flow: outcome.flow ?? { set: {}, removed: [] } };
}

export default { runScript, without };
