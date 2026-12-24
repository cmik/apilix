/**
 * Stand-in for packages/core/src/request-engine.js when the real collection runner is bundled for the browser
 * (light mode): the same two names the runner uses, backed by the browser engine.
 */
import { flattenItems, flattenItemsWithScripts } from '@apilix/core/flatten-items';
import { executeInBrowser } from '../webEngine';
import type { ExecutePayload } from '../../api';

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
  }, { childDepth: ctx.childDepth, conditionalExecution: ctx.conditionalExecution, iteration: ctx.iteration, schemaCheck: ctx.schemaCheck, signal: runSignal });
}

export { flattenItems, flattenItemsWithScripts };
export default { executeRequest, flattenItems, flattenItemsWithScripts };
