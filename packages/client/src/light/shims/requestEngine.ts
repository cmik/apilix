/**
 * Stand-in for packages/core/src/request-engine.js when the real collection runner is bundled for the browser
 * (light mode), with the flow runner: the names they use, backed by the browser engine.
 */
import { flattenItems, flattenItemsWithScripts } from '@apilix/core/flatten-items';
import { executeInBrowser, type WrittenSink } from '../webEngine';
import type { ExecutePayload } from '../../api';
import { webSettings } from '../webSettings';
import { WIRE_TEXT } from '../wireText';

interface RunnerContext {
  environment?: Record<string, string>;
  collectionVariables?: Record<string, string>;
  globals?: Record<string, string>;
  dataRow?: Record<string, string>;
  collVars?: ExecutePayload['collVars'];
  cookies?: ExecutePayload['cookies'];
  collectionItems?: ExecutePayload['collectionItems'];
  conditionalExecution?: boolean;
  schemaRegistry?: ExecutePayload['schemas'];
  childDepth?: number;
  iteration?: number;
  secretKeys?: string[];
  allowedDomains?: string[] | null;
  schemaCheck?: ((item: unknown, result: unknown) => { name: string; skipped?: boolean } | null) | null;
  /** The names scripts write, by scope (flows). */
  writtenSink?: WrittenSink;
  /** Stops the request being sent. A flow has its own; the Runner uses the one of `setRunSignal`. */
  signal?: AbortSignal;
  /** The time left to the block that sends it. */
  maxTimeout?: number;
}

// The Runner stops the request in flight through the signal of the run it is executing (set by webRunner).
let runSignal: AbortSignal | undefined;
export function setRunSignal(signal: AbortSignal | undefined) { runSignal = signal; }

export async function executeRequest(item: ExecutePayload['item'], ctx: RunnerContext) {
  return executeInBrowser({
    item,
    environment: ctx.environment ?? {},
    collectionVariables: ctx.collectionVariables ?? {},
    globals: ctx.globals ?? {},
    dataRow: ctx.dataRow,
    collVars: ctx.collVars,
    cookies: ctx.cookies,
    collectionItems: ctx.collectionItems,
    schemas: ctx.schemaRegistry,
    secretKeys: ctx.secretKeys,
    allowedDomains: ctx.allowedDomains ?? undefined,
  }, { childDepth: ctx.childDepth, conditionalExecution: ctx.conditionalExecution, iteration: ctx.iteration, schemaCheck: ctx.schemaCheck, writtenSink: ctx.writtenSink, signal: ctx.signal ?? runSignal, maxTimeout: ctx.maxTimeout });
}

/** As in request-engine.js: the last one wins. */
export function buildVariables(environment: Vars, collectionVariables: Vars, globals: Vars, dataRow: Vars, collVars?: Array<{ key?: string; value?: string; disabled?: boolean }>): Vars {
  const defaults = Object.fromEntries((collVars ?? []).filter(v => v.key && !v.disabled).map(v => [v.key, v.value]));
  return { ...defaults, ...globals, ...collectionVariables, ...environment, ...dataRow } as Vars;
}
type Vars = Record<string, string>;

/** The browser keeps the cookies itself: the jar never changes. */
export const mergeCookies = <T>(jar: T, _added: unknown): T => jar;
export const scriptLimits = () => ({ maxChildDepth: webSettings.childRequestMaxDepth });

export { flattenItems, flattenItemsWithScripts, WIRE_TEXT };
export default { executeRequest, flattenItems, flattenItemsWithScripts, buildVariables, mergeCookies, scriptLimits, WIRE_TEXT };
