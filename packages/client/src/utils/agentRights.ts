/**
 * Rights of the MCP server when they are managed in the app (Settings > Agent). The document has the format of
 * `apilix mcp --policy`; the server reads it before each call and checks it again itself, so this file is for
 * editing and for refusing what the server would refuse.
 */

export const RIGHTS_FEATURES: { feature: string; label: string; rights: string[] }[] = [
  { feature: 'workspaces', label: 'Workspaces', rights: ['read', 'create', 'write', 'delete'] },
  { feature: 'requests', label: 'Collections and requests', rights: ['read', 'write', 'delete'] },
  { feature: 'flows', label: 'Flows', rights: ['read', 'write', 'delete'] },
  { feature: 'environments', label: 'Environments and variables', rights: ['read', 'write', 'delete'] },
  { feature: 'runner', label: 'Running requests', rights: ['read', 'execute'] },
  { feature: 'databases', label: 'Database connections', rights: ['read', 'write', 'execute'] },
  { feature: 'mocks', label: 'Mock server', rights: ['read', 'write', 'execute'] },
  { feature: 'history', label: 'Request history', rights: ['read'] },
  { feature: 'docs', label: 'API documentation', rights: ['read'] },
];

export type RightsDoc = {
  version?: number;
  global?: Record<string, unknown>;
  workspaces?: Record<string, Record<string, unknown>>;
  created?: Record<string, unknown>;
  [k: string]: unknown;
};

/** What the server grants when nothing says otherwise. */
export const DEFAULT_GRANTED: Record<string, string[]> = { requests: ['read'], flows: ['read'], environments: ['read'], docs: ['read'], runner: ['read'] };

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Rights of one feature in a block (the runner is an object: rights + hosts). */
export function rightsOf(block: Record<string, unknown> | undefined, feature: string): string[] {
  const v = block?.[feature];
  if (feature === 'runner' && v && typeof v === 'object' && !Array.isArray(v)) return asList((v as { rights?: unknown }).rights);
  return asList(v);
}

export function hostsOf(doc: RightsDoc | undefined): { hosts: string[]; any: boolean } {
  const r = doc?.global?.runner;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { hosts: [], any: false };
  const o = r as { allowHosts?: unknown; allowAnyHost?: unknown };
  return { hosts: asList(o.allowHosts), any: o.allowAnyHost === true };
}

/** A complete block: every feature listed, so that it replaces the defaults instead of inheriting them. */
function fullBlock(from: Record<string, unknown> | undefined, withHosts: RightsDoc | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const { feature } of RIGHTS_FEATURES) {
    const list = from ? rightsOf(from, feature) : (DEFAULT_GRANTED[feature] ?? []);
    out[feature] = feature === 'runner' && withHosts ? runnerOf(list, hostsOf(withHosts)) : list;
  }
  return out;
}

function runnerOf(rights: string[], h: { hosts: string[]; any: boolean }): unknown {
  return h.hosts.length || h.any ? { rights, ...(h.hosts.length ? { allowHosts: h.hosts } : {}), ...(h.any ? { allowAnyHost: true } : {}) } : rights;
}

/** Start from what the server runs with (or the defaults), so that turning the setting on changes nothing by itself. */
export function startingDoc(fromServer?: RightsDoc): RightsDoc {
  const g = fromServer?.global;
  // what the server does not name, it does not grant; but an older one does not know the flows: they go with the requests they show
  const flows = g && !('flows' in g) && rightsOf(g, 'requests').includes('read') ? { flows: ['read'] } : {};
  const doc: RightsDoc = { version: 1, global: fullBlock(g ? { ...g, ...flows } : undefined, fromServer) };
  if (fromServer?.workspaces && Object.keys(fromServer.workspaces).length) doc.workspaces = JSON.parse(JSON.stringify(fromServer.workspaces));
  // the rights of workspaces the agent creates: dropping them would fall back to the server's broader default
  if (fromServer?.created && typeof fromServer.created === 'object') doc.created = JSON.parse(JSON.stringify(fromServer.created));
  return doc;
}

/** Is the connected server one that does not know the flows? It would refuse the whole document, and grant nothing. */
export const isOldServer = (said: { features?: unknown } | null): boolean => !!said && !(Array.isArray(said.features) && said.features.includes('flows'));
/** The document without the feature an old server does not know. */
export function forOldServer(doc: RightsDoc): RightsDoc {
  const { flows: _flows, ...global } = doc.global ?? {};
  const less = (b: Record<string, unknown>) => Object.fromEntries(Object.entries(b).filter(([k]) => k !== 'flows'));
  return {
    ...doc,
    ...(doc.global ? { global } : {}),
    ...(doc.workspaces ? { workspaces: Object.fromEntries(Object.entries(doc.workspaces).map(([id, b]) => [id, less(b)])) } : {}),
    ...(doc.created ? { created: less(doc.created) } : {}),
  };
}

/** What a file saved before a feature existed does not list, the server grants by default. */
const globalOf = (doc: RightsDoc): Record<string, unknown> => ({ ...DEFAULT_GRANTED, ...doc.global });

/** Scope: 'global', or the id of a workspace that has its own rights. */
export function blockOf(doc: RightsDoc, scope: string): Record<string, unknown> {
  return scope === 'global' ? globalOf(doc) : { ...globalOf(doc), ...doc.workspaces?.[scope] };
}

export function setRight(doc: RightsDoc, scope: string, feature: string, right: string, on: boolean): RightsDoc {
  const next: RightsDoc = JSON.parse(JSON.stringify(doc));
  const block = scope === 'global' ? (next.global = globalOf(next)) : ((next.workspaces ??= {})[scope] ??= fullBlock(globalOf(doc), undefined));
  if (!(feature in block)) block[feature] = rightsOf(globalOf(doc), feature);
  const list = new Set(rightsOf(block, feature));
  if (on) list.add(right); else list.delete(right);
  // dropping read drops what needs it (write; the server refuses write without read)
  if (!list.has('read') && RIGHTS_FEATURES.find((f) => f.feature === feature)?.rights.includes('read')) { list.delete('write'); list.delete('delete'); list.delete('create'); }
  if (!list.has('write') && feature !== 'workspaces' && feature !== 'runner') list.delete('delete');
  const arr = [...list];
  if (feature === 'runner' && scope === 'global') block[feature] = runnerOf(arr, hostsOf(doc));
  else block[feature] = arr;
  return next;
}

export function setHosts(doc: RightsDoc, hosts: string[], any: boolean): RightsDoc {
  const next: RightsDoc = JSON.parse(JSON.stringify(doc));
  next.global ??= {};
  next.global.runner = runnerOf(rightsOf(next.global, 'runner'), { hosts, any });
  return next;
}

export function setOverride(doc: RightsDoc, workspaceId: string, on: boolean): RightsDoc {
  const next: RightsDoc = JSON.parse(JSON.stringify(doc));
  if (on) (next.workspaces ??= {})[workspaceId] = fullBlock(globalOf(doc), undefined) as Record<string, unknown>;
  else if (next.workspaces) { delete next.workspaces[workspaceId]; if (!Object.keys(next.workspaces).length) delete next.workspaces; }
  return next;
}

const HOST = /^(\*\.)?[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$|^\[[0-9a-f:.]+\](:\d{1,5})?$/i;

/** The message the server would answer with, or null. */
export function validateRights(doc: RightsDoc): string | null {
  const { hosts, any } = hostsOf(doc);
  if (any && hosts.length) return 'Choose either a list of hosts or "any host", not both.';
  for (const h of hosts) if (!HOST.test(h.trim())) return `"${h}" is not a host name (use example.com, *.example.com or host:port).`;
  const scopes: [string, Record<string, unknown>][] = [['all workspaces', doc.global ?? {}], ...Object.entries(doc.workspaces ?? {}).map(([id, b]) => [`workspace ${id}`, b] as [string, Record<string, unknown>])];
  let anyRun = false;
  for (const [label, block] of scopes) {
    // a workspace block is partial: what it does not list comes from the global rights (as the server computes it)
    const g = (f: string) => new Set(rightsOf(f in block ? block : (doc.global ?? {}), f));
    for (const { feature } of RIGHTS_FEATURES) {
      if (g(feature).has('write') && !g(feature).has('read')) return `${label}: "${feature}" has write without read.`;
    }
    const runs = g('runner').has('execute') || g('databases').has('execute');
    if (g('runner').has('execute')) anyRun = true;
    if (g('requests').has('write') && runs) return `${label}: writing requests together with running requests or database queries is refused (an agent could write a script, then run it).`;
  }
  if (anyRun && !hosts.length && !any) return 'Running requests needs the hosts they may reach (or "any host").';
  if (!anyRun && (hosts.length || any)) return 'Hosts are listed but nothing grants running requests.';
  return null;
}
