import { hasLooseScript, sendsRequest, subFlows } from '@apilix/core/flow-model';
import type { ApilixFlow, AppEnvironment, AppSettings, AppState } from '../types';
import { allowedDomainsFor } from './domains';
import { drawable } from './flowEdit';
import { scriptSecretKeys } from './scriptSecrets';

// What a run of a flow is made of, for the editor and for the schedules.

export type FlowRunSources = Pick<AppState, 'flows' | 'collections' | 'environments' | 'activeEnvironmentId' | 'globalVariables' | 'globalVariableMeta' | 'collectionVariables' | 'cookieJar' | 'databases' | 'responseSchemas' | 'schemaRunMode'> & { settings?: AppSettings };

/** The environment a flow runs with: the one of its Start block, else the active one. */
export function flowEnvironment(flow: ApilixFlow, sources: Pick<AppState, 'environments' | 'activeEnvironmentId'>): AppEnvironment | undefined {
  const chosen = drawable(flow.nodes).find(n => n.type === 'start')?.data.environmentId;
  return sources.environments.find(e => e._id === (chosen || sources.activeEnvironmentId));
}

/** The collections a flow uses, by itself or by the flows it runs, in the order of the workspace. */
export function flowCollections(flow: ApilixFlow, collections: AppState['collections'], flows: readonly ApilixFlow[]): AppState['collections'] {
  const used = new Set([flow, ...subFlows(flow, flows).flows].flatMap(f => drawable(f.nodes)).filter(n => sendsRequest(n) || n.type === 'script').map(n => n.data.collectionId));
  return collections.filter(c => used.has(c._id));
}

/** What the server needs to run a flow: only the collections it uses, with the protections set for each. */
export function buildFlowPayload(flow: ApilixFlow, sources: FlowRunSources, inputs: Record<string, string> = {}, instead?: AppEnvironment): Record<string, unknown> {
  const environment = instead ?? flowEnvironment(flow, sources);
  const collections = flowCollections(flow, sources.collections, sources.flows);
  const vars: Record<string, string> = {};
  for (const row of environment?.values ?? []) if (row.enabled) vars[row.key] = row.value;
  return {
    flow,
    flows: subFlows(flow, sources.flows).flows,
    collections,
    // only for the check that the environment of the Start block is still there: not when another one takes its place
    ...(instead ? {} : { environments: sources.environments.map(e => ({ _id: e._id })) }),
    environment: vars,
    globals: sources.globalVariables,
    collectionVariables: Object.fromEntries(collections.map(c => [c._id, sources.collectionVariables[c._id] ?? {}])),
    inputs,
    cookies: sources.cookieJar,
    databases: sources.databases ?? [],
    schemas: sources.responseSchemas,
    schemaMode: sources.schemaRunMode,
    // '': for the scripts that go by no collection, kept from the secrets of every one (a block can copy them into the flow)
    secretKeys: Object.fromEntries([...collections.map(c => [c._id, scriptSecretKeys(sources, c._id, environment, c.variable)]), ...(hasLooseScript(flow, sources.flows) ? [['', scriptSecretKeys(sources, undefined, environment, collections.flatMap(c => c.variable ?? []))]] : [])]),
    // never shown in the results, even when scripts may read them
    hiddenKeys: scriptSecretKeys({ globalVariableMeta: sources.globalVariableMeta }, undefined, environment, collections.flatMap(c => c.variable ?? [])),
    allowedDomains: Object.fromEntries(collections.map(c => [c._id, allowedDomainsFor(sources.settings, c._id) ?? null])),
  };
}
