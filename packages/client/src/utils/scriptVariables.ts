import type { AppAction } from '../types';
import type { ExecuteResult } from '../api';

type Scope = Record<string, string>;
export interface SentVariables {
  environmentId: string | null;
  collectionId: string;
  environment: Scope;
  collectionVariables: Scope;
  globals: Scope;
}

/** What differs from what was sent, so that a slow request does not write old values back over newer ones. */
function changes(sent: Scope, back: Scope | undefined): { set: Scope; removed: string[] } | null {
  if (!back) return null;
  const set = Object.fromEntries(Object.entries(back).filter(([k, v]) => !Object.hasOwn(sent, k) || sent[k] !== v));
  // a variable without a value is not in the JSON that is sent: missing from the answer, it was not removed
  const removed = Object.keys(sent).filter(k => sent[k] !== undefined && !Object.hasOwn(back, k));
  return Object.keys(set).length || removed.length ? { set, removed } : null;
}

/** The changes the scripts of a request made to the variables, for the environment and collection it was sent with. */
export function scriptVariableActions(result: Pick<ExecuteResult, 'updatedEnvironment' | 'updatedCollectionVariables' | 'updatedGlobals'>, sent: SentVariables): AppAction[] {
  const actions: AppAction[] = [];
  const env = changes(sent.environment, result.updatedEnvironment);
  if (env && sent.environmentId) actions.push({ type: 'UPDATE_ACTIVE_ENV_VARS', payload: env.set, removed: env.removed, environmentId: sent.environmentId });
  const coll = changes(sent.collectionVariables, result.updatedCollectionVariables);
  if (coll) actions.push({ type: 'UPDATE_COLLECTION_VARS', payload: { collectionId: sent.collectionId, vars: coll.set, removed: coll.removed } });
  const globals = changes(sent.globals, result.updatedGlobals);
  if (globals) actions.push({ type: 'UPDATE_GLOBAL_VARS', payload: globals.set, removed: globals.removed });
  return actions;
}
