// A flow as a file: what leaves the workspace, and what a file brings to it (see @apilix/core/flow-package for the format).
import { MAX_FLOWS } from '@apilix/core/flow-model';
import { buildFlowPackage, connectionsOf, readFlowPackage, requestsOf, type FlowPackage } from '@apilix/core/flow-package';
import { flowToN8n } from '@apilix/core/flow-n8n';
import type { ApilixFlow, AppAction, AppCollection, AppState, CollectionEvent, CollectionItem, CollectionRequest, CollectionVariable, FlowNode, ResponseSchema } from '../types';
import { freeName, newId } from './flowEdit';
import { knownSecrets } from './flowInputs';
import { mergeImportedSchemas, readImportedSchemas, schemasUsedByItems } from './responseSchemas';
import { approveCollection, pendingFlowScripts, pendingScripts, quarantineCollection, quarantineFlow, type PendingScript } from './scriptQuarantine';

/** Of a file to import. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

type Workspace = Pick<AppState, 'flows' | 'collections' | 'environments' | 'databases' | 'responseSchemas' | 'globalVariables' | 'globalVariableMeta' | 'collectionVariables'>;

export interface FlowExportOptions { includeRequests: boolean; includeCredentials: boolean }

export function exportFlow(flow: ApilixFlow, state: Workspace, options: FlowExportOptions) {
  // a script that waits for a review still does in the file, also for the command line
  const { file, ...told } = buildFlowPackage(flow, { flows: state.flows, collections: state.collections.map(c => withCurrentValues(c, state.collectionVariables)), environments: state.environments, databases: state.databases ?? [] }, {
    ...options,
    secretValues: knownSecrets(state),
    schemasOf: (collections, scripts) => [...new Map([...collections.map(approveCollection).flatMap(c => schemasUsedByItems(c.item, state.responseSchemas, c.event)), ...schemasUsedByItems([], state.responseSchemas, asEvents(scripts))].map(s => [s.id, s])).values()].map(({ history: _history, ...s }) => { void _history; return s as ResponseSchema; }),
  });
  const inFile = new Set((file.collections as AppCollection[]).map(c => c._id));
  const saved = state.collections.filter(c => inFile.has(c._id) && Object.hasOwn(state.collectionVariables, c._id))
    .flatMap(c => Object.keys(state.collectionVariables[c._id] ?? {}).filter(name => !(c.variable ?? []).some(v => v.key === name)));
  const warnings = saved.length > 0 ? [...told.warnings, `Variables that scripts saved in a collection are not in the file: ${saved.slice(0, 5).join(', ')}${saved.length > 5 ? '…' : ''}`] : told.warnings;
  return { ...told, warnings, content: JSON.stringify(file, null, 2) };
}

/** The same, as a workflow of n8n. `notes`: what is not converted, or not quite the same there. */
export function exportFlowToN8n(flow: ApilixFlow, state: Workspace & Pick<AppState, 'activeEnvironmentId' | 'settings'>, includeCredentials: boolean) {
  const { content, masked, warnings } = exportFlow(flow, state, { includeRequests: true, includeCredentials });
  const chosen = flow.nodes.find(n => n?.type === 'start')?.data?.environmentId || state.activeEnvironmentId;
  const environment = state.environments.find(e => e._id === chosen);
  const app: Partial<AppState['settings']> = state.settings ?? {};
  const leftOut = [app.proxyEnabled && 'the proxy', app.customCAs && 'the certificate authorities', app.clientCertificates?.length && 'the client certificates', app.tlsExceptions?.length && 'the servers trusted without a valid certificate'].filter((x): x is string => !!x);
  const { workflow, notes } = flowToN8n(readFlowFile(content), { otherVariables: [...(environment?.values ?? []).filter(v => v.enabled !== false).map(v => v.key), ...Object.keys(state.globalVariables)], settings: { timeout: app.requestTimeout, followRedirects: app.followRedirects, sslVerification: app.sslVerification, leftOut, checkDomains: app.checkDomains !== false } });
  return { content: JSON.stringify(workflow, null, 2), notes, masked, warnings };
}

/** The collection with the values its variables have now: they win over those it was made with. What scripts saved under other names stays here. */
function withCurrentValues(c: AppCollection, values: AppState['collectionVariables']): AppCollection {
  const now = new Map(Object.entries((Object.hasOwn(values, c._id) && values[c._id]) || {}));
  if (now.size === 0) return c;
  const done = new Set<string>();
  const rows = (c.variable ?? []).flatMap(v => {
    const value = now.get(v.key);
    if (value === undefined) return [v];
    if (done.has(v.key)) return [];
    done.add(v.key);
    const { disabled: _off, ...row } = v; // a run uses the value it has now, whatever the row says
    void _off;
    return [{ ...row, value }];
  });
  return { ...c, variable: rows };
}

const asEvents = (scripts: string[]): CollectionEvent[] => scripts.map(exec => ({ listen: 'test', script: { type: 'text/javascript', exec } }));

export const flowFilename = (name: string, ending = 'flow'): string => `${name.replace(/[^\p{L}\p{N}._ -]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'flow'}.${ending}.json`;

export function readFlowFile(text: string): FlowPackage {
  let json: unknown;
  try { json = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Error('This file is not JSON'); }
  return readFlowPackage(json);
}

export interface FlowImportPlan {
  /** As they will be added, the main one first. */
  flows: ApilixFlow[];
  /** The collections to add. */
  collections: AppCollection[];
  schemas: ResponseSchema[] | null;
  /** The collections of the workspace whose requests are used. */
  reused: string[];
  /** What the user has to do or to know. */
  notes: string[];
  /** What it brings and is disabled until the user reviews it. */
  waiting: PendingScript[];
}

const only = <T,>(found: T[]): T | undefined => (found.length === 1 ? found[0] : undefined);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The requests the flows send, by collection, and the collections their scripts go by. */
function usedBy(flows: readonly ApilixFlow[]): Map<string, Set<string>> {
  const used = new Map<string, Set<string>>();
  for (const n of flows.flatMap(f => f.nodes)) {
    const d = n?.data as { collectionId?: unknown; requestId?: unknown } | undefined;
    if (typeof d?.collectionId !== 'string' || !d.collectionId) continue;
    if (!used.has(d.collectionId)) used.set(d.collectionId, new Set());
    if (typeof d.requestId === 'string' && d.requestId) used.get(d.collectionId)!.add(d.requestId);
  }
  return used;
}

/**
 * What importing this file does, without doing it. Everything is added under new ids: nothing of the workspace changes.
 * `reuse`: link the blocks to the requests of the workspace when it already has them all, instead of adding them again.
 */
export function planFlowImport(file: FlowPackage, state: Workspace, reuse = true): FlowImportPlan {
  const notes: string[] = [];
  const reused: string[] = [];
  const added: AppCollection[] = [];
  const used = usedBy(file.flows);
  const mine = state.collections.map(c => ({ c, requests: requestsOf(c) }));
  const idsOf = (items: CollectionItem[]): Array<string | undefined> => items.flatMap(i => [i.id, ...idsOf(i.item ?? [])]);
  const taken = new Set(state.collections.flatMap(c => idsOf(c.item)));
  const nameOf = (c: AppCollection) => c.info?.name ?? '';
  /** Old collection -> the new one, and the requests that go by another id there. */
  const moved = new Map<string, { to: string; requests: Map<string, string> }>();
  let lost = 0;

  // a collection keeps the id it had in the file it came from
  const comesFrom = (c: AppCollection, id: string) => c._id === id || c.info?._postman_id === id;
  const having = (id: string, name: string, wanted: ReadonlySet<string>) => {
    const all = mine.filter(m => (wanted.size > 0 ? [...wanted].every(r => m.requests.some(x => x.id === r)) : comesFrom(m.c, id)));
    return all.find(m => m.c._id === id) ?? all.find(m => comesFrom(m.c, id)) ?? all.find(m => nameOf(m.c) === name) ?? all[0];
  };
  for (const c of file.collections) {
    const wanted = used.get(c._id);
    if (!wanted) continue;
    const present = new Set([...wanted].filter(id => requestsOf(c).some(r => r.id === id)));
    // with those that the scripts run
    const here = reuse ? having(c._id, nameOf(c), new Set(requestsOf(c).flatMap(r => r.id ?? []))) : undefined;
    if (here) {
      moved.set(c._id, { to: here.c._id, requests: new Map([...present].map(id => [id, id])) });
      reused.push(nameOf(here.c));
      continue;
    }
    // two items of the same id would be taken for each other
    const requests = new Map<string, string>();
    const renew = (items: CollectionItem[]): CollectionItem[] => items.map(item => {
      const id = !item.id || taken.has(item.id) ? newId() : item.id;
      taken.add(id);
      if (item.id && !item.item && !requests.has(item.id)) requests.set(item.id, id);
      return { ...item, id, ...(item.item ? { item: renew(item.item) } : {}) };
    });
    const copy: AppCollection = { ...c, _id: newId(), info: { ...c.info, _postman_id: c._id }, item: renew(c.item) };
    moved.set(c._id, { to: copy._id, requests });
    added.push(copy);
  }
  for (const link of file.links) {
    if (moved.has(link._id) || !used.has(link._id)) continue;
    const wanted = new Set(link.requests.map(r => r.id));
    // the collection with them all, else the one it was, else the only one of this name
    const here = having(link._id, link.name, wanted) ?? mine.find(m => m.c._id === link._id) ?? mine.find(m => comesFrom(m.c, link._id)) ?? only(mine.filter(m => nameOf(m.c) === link.name));
    if (!here) continue;
    const found = link.requests.flatMap(r => { const x = here.requests.find(y => y.id === r.id) ?? only(here.requests.filter(y => y.name === r.name && (y.item.request?.method ?? '') === r.method)); return x?.id ? [[r.id, x.id] as const] : []; });
    moved.set(link._id, { to: here.c._id, requests: new Map(found) });
    reused.push(nameOf(here.c));
    const missing = link.requests.filter(r => !used.get(link._id)!.has(r.id) && !found.some(([id]) => id === r.id));
    if (missing.length > 0) notes.push(`Not in "${nameOf(here.c)}", but run by a script: ${missing.map(r => `"${r.name}"`).join(', ')}.`);
  }

  const databases = state.databases ?? [];
  const unknown = new Set<string>();
  const connection = (id: string): string => {
    if (databases.some(d => d._id === id)) return id;
    const was = file.databases.find(d => d._id === id);
    const here = was && only(databases.filter(d => d.name === was.name && d.type === was.type));
    if (!here) unknown.add(was ? `"${was.name}"` : 'a connection');
    return here ? here._id : id;
  };
  const connected = (items: CollectionItem[]): CollectionItem[] => items.map(item => (item.item ? { ...item, item: connected(item.item) } : { ...item, request: withConnections(item.request, connection) }));

  const environments = new Map<string, string>();
  for (const e of file.environments) {
    const here = state.environments.find(x => x._id === e._id) ?? only(state.environments.filter(x => x.name === e.name));
    if (here) environments.set(e._id, here._id);
  }

  const flowIds = new Map(file.flows.map(f => [f.id, newId()]));
  const all = [...state.flows];
  const names = new Map<string, string>();
  const ordered = [file.flow, ...file.flows.filter(f => f !== file.flow)];
  for (const f of ordered) {
    const name = freeName(f.name, all);
    names.set(f.id, name);
    all.push({ ...f, name });
  }
  const withoutEnvironment = new Set<string>();
  const move = (node: FlowNode): FlowNode => {
    if (!node?.data || typeof node.data !== 'object') return node;
    const d = { ...node.data };
    if (typeof d.collectionId === 'string' && d.collectionId) {
      const to = moved.get(d.collectionId);
      const request = typeof d.requestId === 'string' && d.requestId ? to?.requests.get(d.requestId) : undefined;
      if (node.type === 'script' ? !to : !request) { lost++; d.collectionId = ''; if ('requestId' in d) d.requestId = ''; }
      else { d.collectionId = to!.to; if (request) d.requestId = request; }
    }
    if (node.type === 'flow' && typeof d.flowId === 'string' && flowIds.has(d.flowId)) {
      if (names.get(d.flowId) !== file.flows.find(f => f.id === d.flowId)?.name) d.name = names.get(d.flowId);
      d.flowId = flowIds.get(d.flowId);
    } else if (node.type === 'flow') d.flowId = '';
    if (node.type === 'start' && typeof d.environmentId === 'string' && d.environmentId) {
      if (!environments.has(d.environmentId)) withoutEnvironment.add(file.environments.find(e => e._id === d.environmentId)?.name ?? '');
      d.environmentId = environments.get(d.environmentId) ?? '';
    }
    return { ...node, data: d };
  };
  const at = new Date().toISOString();
  const flows = ordered.map(f => quarantineFlow({ ...f, id: flowIds.get(f.id)!, name: names.get(f.id)!, nodes: f.nodes.map(move), updatedAt: at }));
  const collections = added.map(c => quarantineCollection({ ...c, item: connected(c.item) }));
  const incoming = readImportedSchemas({ schemas: file.responseSchemas });
  // the requests that are already here have their schemas; the Script blocks may not
  const needed = collections.length > 0 ? incoming : schemasUsedByItems([], incoming, asEvents(file.flows.flatMap(f => f.nodes).flatMap(n => [n?.data?.script, n?.data?.apilixPendingScript]).filter((s): s is string => typeof s === 'string')));
  const merged = needed.length > 0 ? mergeImportedSchemas(state.responseSchemas, needed) : null;
  for (const s of merged ? needed : []) {
    const before = state.responseSchemas.find(x => x.id === s.id);
    const now = merged!.schemas.find(x => x.id === s.id);
    if (before && JSON.stringify(before.schema) !== JSON.stringify(s.schema)) notes.push(`The response schema "${before.name}" is not the same in the file: yours is used.`);
    else if (!before && now && now.name !== s.name) notes.push(`The response schema "${s.name}" is added as "${now.name}", because you have another one of that name: change it in the scripts that use matchSchema("${s.name}").`);
  }

  if (lost > 0) notes.push(`${plural(lost, 'block')} without ${lost === 1 ? 'its' : 'their'} request or collection: choose ${lost === 1 ? 'it' : 'them'} in the editor.`);
  const secretsOf = (o: { variable?: CollectionVariable[]; item?: CollectionItem[] }): string[] => [...(o.variable ?? []).filter(v => v.value === '' && (v.type === 'secret' || (v as { secret?: boolean }).secret === true)).map(v => v.key), ...(o.item ?? []).flatMap(secretsOf)];
  const empty = [...new Set(collections.flatMap(secretsOf))];
  if (empty.length > 0) notes.push(`Give their value to the secret variables: ${empty.slice(0, 10).join(', ')}${empty.length > 10 ? '…' : ''}.`);
  if (unknown.size > 0) notes.push(`Database connection not found: ${[...unknown].join(', ')}. Choose another one in the requests that use it.`);
  for (const name of withoutEnvironment) notes.push(`${name ? `The environment "${name}" is not in this workspace` : 'Its environment is not in this workspace'}: the flow uses the active one.`);
  return { flows, collections, schemas: merged && merged.added > 0 ? merged.schemas : null, reused: [...new Set(reused)], notes, waiting: [...collections.flatMap(c => pendingScripts(c, '')), ...pendingFlowScripts(flows)] };
}

function withConnections(request: CollectionRequest | undefined, to: (id: string) => string): CollectionRequest | undefined {
  if (!request || connectionsOf(request).length === 0) return request;
  const { mongodb, sql, database } = request;
  return {
    ...request,
    ...(mongodb?.connection && 'connectionId' in mongodb.connection && mongodb.connection.connectionId ? { mongodb: { ...mongodb, connection: { ...mongodb.connection, connectionId: to(mongodb.connection.connectionId) } } } : {}),
    ...(sql?.connectionId ? { sql: { ...sql, connectionId: to(sql.connectionId) } } : {}),
    ...(database?.connectionId ? { database: { ...database, connectionId: to(database.connectionId) } } : {}),
  };
}

/** What keeps this plan from being applied, or ''. */
export const importProblem = (plan: FlowImportPlan, state: Pick<AppState, 'flows'>): string =>
  (state.flows.length + plan.flows.length > MAX_FLOWS ? `A workspace holds ${MAX_FLOWS} flows at most: this file has ${plan.flows.length}, there ${state.flows.length === 1 ? 'is' : 'are'} already ${state.flows.length}.` : '');

export function applyFlowImport(plan: FlowImportPlan, dispatch: (action: AppAction) => void): void {
  if (plan.schemas) dispatch({ type: 'SCHEMA_SET_ALL', payload: plan.schemas });
  for (const c of plan.collections) dispatch({ type: 'ADD_COLLECTION', payload: c });
  for (const f of plan.flows) dispatch({ type: 'FLOW_ADD', payload: f });
}
