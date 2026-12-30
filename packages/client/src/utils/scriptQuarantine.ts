/**
 * Scripts that come from an imported file, or that sync brings and this computer does not know, are set aside until
 * the user has reviewed them: they move to a separate field that nothing executes (not the app, the runner, the CLI
 * or an agent), and travel with their item when it is moved or copied. Enabling them moves them back. The sandbox
 * limits what a script can reach, but within the apx API it still acts for the user: sends requests, uses databases.
 *
 * Sync: setting a script aside is a choice of this computer, so it never leaves it. The remote, the merge and the
 * comparisons only see the scripts as they were received (`toWire`); `receiveSynced` makes the local copy.
 */
import { readFlows } from '@apilix/core/flow-model';
import type { ApilixFlow, AppCollection, CollectionEvent, CollectionItem, MockRoute, WorkspaceData } from '../types';

export interface PendingScript { where: string; kind: string; code: string }

const codeOf = (e: CollectionEvent): string => {
  const exec = e?.script?.exec;
  return Array.isArray(exec) ? exec.join('\n') : String(exec ?? '');
};
const written = (events: CollectionEvent[] | undefined) => (events ?? []).filter((e) => codeOf(e).trim() !== '');

/** Two scripts of the same place, each in its own block scope: neither is lost. */
const joined = (first: string, second: string) => `{\n${first}\n}\n{\n${second}\n}`;
const both = (first?: string, second?: string) => (!first?.trim() ? second : !second?.trim() ? first : joined(first, second));

/** Both lists, one entry per kind. */
function mergeEvents(first: CollectionEvent[], second: CollectionEvent[]): CollectionEvent[] {
  const out = [...first];
  for (const e of second) {
    const i = out.findIndex((o) => o.listen === e.listen);
    if (i < 0) out.push(e);
    else out[i] = { ...out[i], script: { ...out[i].script, exec: joined(codeOf(out[i]), codeOf(e)).split('\n') } };
  }
  return out;
}

type Node = { event?: CollectionEvent[]; apilixPendingEvent?: CollectionEvent[]; item?: CollectionItem[]; request?: CollectionItem['request'] };

// ─── Sync ───────────────────────────────────────────────────────────────────

/** Puts the scripts a sync set aside back where they were (this node only, always a copy). */
function restoreNode(node: Node): Node {
  const next: Node = { ...node };
  // the mark only means something on a waiting script
  if (next.event?.some((e) => e?.apilixSyncAt !== undefined)) next.event = next.event.map(({ apilixSyncAt: _mark, ...e }) => { void _mark; return e; });
  const held = (next.apilixPendingEvent ?? []).filter((e) => e.apilixSyncAt !== undefined);
  if (held.length) {
    const rest = next.apilixPendingEvent!.filter((e) => e.apilixSyncAt === undefined);
    if (rest.length) next.apilixPendingEvent = rest;
    else delete next.apilixPendingEvent;
    const kinds = new Set(held.map((e) => e.listen));
    const events = (next.event ?? []).filter((e) => !kinds.has(e.listen));
    for (const { apilixSyncAt, ...e } of [...held].sort((a, b) => a.apilixSyncAt! - b.apilixSyncAt!)) events.splice(apilixSyncAt!, 0, e);
    // a script of the same kind written here meanwhile is kept, after the received one
    next.event = written(next.event).filter((e) => kinds.has(e.listen)).reduce((all, mine) => mergeEvents(all, [mine]), events);
  }
  const mongo = next.request?.mongodb;
  if (mongo?.apilixPendingSync) next.request = { ...next.request!, mongodb: restoreRoute(mongo) };
  return next;
}

type Held = { script?: string; apilixPendingScript?: string; apilixPendingSync?: true; apilixPendingImport?: string };

function restoreRoute<T extends Held>(route: T): T {
  if (!route.apilixPendingSync) return route;
  const { apilixPendingScript, apilixPendingSync: _mark, apilixPendingImport, ...rest } = route;
  void _mark;
  return { ...rest, script: both(apilixPendingScript, rest.script), ...(apilixPendingImport !== undefined ? { apilixPendingScript: apilixPendingImport } : {}) } as unknown as T;
}

/** The flow with each of its Script blocks passed through `fn`: their `data` holds a script like a mock route does. */
function mapScripts(flow: ApilixFlow, fn: (data: Held, kind: string) => Held): ApilixFlow {
  if (!flow.nodes.some((n) => n?.type === 'script')) return flow;
  // the same code in another collection may reach other domains, secrets and variables: it is not the one that was reviewed
  return { ...flow, nodes: flow.nodes.map((n) => (n?.type === 'script' && n.data && typeof n.data === 'object' ? { ...n, data: fn(texts(n.data as Held), `flow ${String(n.data.collectionId ?? '')}`) as Record<string, unknown> } : n)) };
}
/** A file can hold anything under these names. */
function texts(data: Held): Held {
  const wrong = (['script', 'apilixPendingScript', 'apilixPendingImport'] as const).filter((k) => data[k] !== undefined && typeof data[k] !== 'string');
  if (wrong.length === 0) return data;
  const out = { ...data };
  for (const k of wrong) delete out[k];
  return out;
}

function restoreTree<T extends Node>(node: T): T {
  const next = restoreNode(node);
  if (next.item) next.item = next.item.map(restoreTree);
  return next as T;
}

/** The workspace as the other computers must see it: scripts waiting here since a sync are back in their place. */
export function toWire(data: WorkspaceData): WorkspaceData {
  return {
    ...data,
    ...(data.collections ? { collections: data.collections.map((c) => restoreTree(c as AppCollection & Node)) } : {}),
    ...(data.mockRoutes ? { mockRoutes: data.mockRoutes.map(restoreRoute) } : {}),
    ...(data.flows ? { flows: readFlows(data.flows).map((f) => mapScripts(f, restoreRoute)) } : {}),
  };
}

const eventKey = (e: CollectionEvent) => `event ${codeOf(e)}`;

/**
 * The code of every script that can run in this workspace. `mixed`: a script waiting here and one written here in the
 * same place are sent as one; when that one comes back, the part written here goes on running.
 */
function runnableScripts(data: WorkspaceData): { known: Set<string>; mixed: Map<string, { theirs: string; mine: string }> } {
  const known = new Set<string>();
  const mixed = new Map<string, { theirs: string; mine: string }>();
  const mix = (kind: string, theirs?: string, mine?: string) => { if (theirs?.trim() && mine?.trim()) mixed.set(`${kind} ${joined(theirs, mine)}`, { theirs, mine }); };
  const walk = (node: Node) => {
    for (const e of written(node.event)) {
      known.add(eventKey(e));
      for (const held of node.apilixPendingEvent ?? []) if (held.apilixSyncAt !== undefined && held.listen === e.listen) mix('event', codeOf(held), codeOf(e));
    }
    const mongo = node.request?.mongodb;
    if (mongo?.script) known.add(`mongo ${mongo.script}`);
    if (mongo?.apilixPendingSync) mix('mongo', mongo.apilixPendingScript, mongo.script);
    node.item?.forEach(walk);
  };
  (data.collections ?? []).forEach((c) => walk(c as AppCollection & Node));
  for (const r of data.mockRoutes ?? []) {
    if (r.script) known.add(`mock ${r.script}`);
    if (r.apilixPendingSync) mix('mock', r.apilixPendingScript, r.script);
  }
  for (const f of data.flows ?? []) {
    mapScripts(f, (d, kind) => {
      if (d.script) known.add(`${kind} ${d.script}`);
      if (d.apilixPendingSync) mix(kind, d.apilixPendingScript, d.script);
      return d;
    });
  }
  return { known, mixed };
}

/**
 * The local copy of what a sync brought: a script already enabled in `local` (same code, wherever it is) stays
 * enabled, any other one waits for the user's review.
 */
export function receiveSynced(received: WorkspaceData, local: WorkspaceData): WorkspaceData {
  const { known, mixed } = runnableScripts(local);
  const holdScript = <T extends Held>(kind: string, route: T): T => {
    if (!route.script?.trim() || known.has(`${kind} ${route.script}`)) return route;
    const { script, apilixPendingScript: imported, ...rest } = route;
    const mix = mixed.get(`${kind} ${script}`);
    return { ...rest, ...(mix ? { script: mix.mine } : {}), apilixPendingScript: mix?.theirs ?? script, apilixPendingSync: true, ...(imported !== undefined ? { apilixPendingImport: imported } : {}) } as unknown as T;
  };
  const hold = <T extends Node>(node: T): T => {
    const next: Node = { ...node };
    const kinds = new Set(written(next.event).filter((e) => !known.has(eventKey(e))).map((e) => e.listen));
    if (kinds.size) {
      const withCode = (e: CollectionEvent, code: string) => ({ ...e, script: { ...e.script, exec: code.split('\n') } });
      const first = (e: CollectionEvent) => next.event!.find((o) => o.listen === e.listen) === e; // the one a script written here joins
      const mixOf = (e: CollectionEvent) => (kinds.has(e.listen) && first(e) ? mixed.get(eventKey(e)) : undefined);
      const held = next.event!.flatMap((e, i) => (kinds.has(e.listen) ? [{ ...(mixOf(e) ? withCode(e, mixOf(e)!.theirs) : e), apilixSyncAt: i }] : []));
      const rest = next.event!.flatMap((e) => (!kinds.has(e.listen) ? [e] : mixOf(e) ? [withCode(e, mixOf(e)!.mine)] : []));
      next.apilixPendingEvent = [...(next.apilixPendingEvent ?? []), ...held];
      if (rest.length) next.event = rest;
      else delete next.event;
    }
    const mongo = next.request?.mongodb;
    if (mongo) next.request = { ...next.request!, mongodb: holdScript('mongo', mongo) };
    if (next.item) next.item = next.item.map(hold);
    return next as T;
  };
  const wire = toWire(received);
  return {
    ...wire,
    ...(wire.collections ? { collections: wire.collections.map((c) => hold(c as AppCollection & Node)) } : {}),
    ...(wire.mockRoutes ? { mockRoutes: wire.mockRoutes.map((r) => holdScript('mock', r)) } : {}),
    ...(wire.flows ? { flows: wire.flows.map((f) => mapScripts(f, (d, kind) => holdScript(kind, d))) } : {}),
  };
}

/**
 * The next sync base when nothing was sent: the remote version, so that local changes still count as such. Cookies and
 * the open environment are not changes to send.
 */
export const unsentBase = (remote: WorkspaceData, local: WorkspaceData): WorkspaceData =>
  ({ ...receiveSynced(remote, local), cookieJar: local.cookieJar, activeEnvironmentId: local.activeEnvironmentId });

/** Added to the message of a sync: how many scripts wait for a review in what it brought, '' for none. */
export function pendingAfterSync(data: WorkspaceData): string {
  const n = countScripts(data.collections ?? []) + pendingRouteScripts(data.mockRoutes ?? []).length + pendingFlowScripts(data.flows ?? []).length;
  return n === 0 ? '' : ` — ${n} script${n === 1 ? '' : 's'} disabled until you review ${n === 1 ? 'it' : 'them'}`;
}

// ─── Import and review ──────────────────────────────────────────────────────

function setAside<T extends Node>(node: T): T {
  const next: Node = restoreNode(node); // a file cannot keep the mark of a sync
  const found = written(next.event);
  if (found.length) {
    next.apilixPendingEvent = mergeEvents(written(next.apilixPendingEvent), found);
    delete next.event;
  }
  const mongo = next.request?.mongodb;
  if (mongo?.script?.trim()) {
    const { script, ...rest } = mongo;
    next.request = { ...next.request!, mongodb: { ...rest, apilixPendingScript: both(rest.apilixPendingScript, script) } };
  }
  if (next.item) next.item = next.item.map(setAside);
  return next as T;
}

function enable<T extends Node>(node: T): T {
  const next: Node = restoreNode(node);
  if (next.apilixPendingEvent) {
    const merged = mergeEvents(next.apilixPendingEvent, written(next.event));
    if (merged.length) next.event = merged;
    delete next.apilixPendingEvent;
  }
  const mongo = next.request?.mongodb;
  if (mongo?.apilixPendingScript !== undefined) {
    const { apilixPendingScript, ...rest } = mongo;
    next.request = { ...next.request!, mongodb: { ...rest, script: both(apilixPendingScript, rest.script) } };
  }
  if (next.item) next.item = next.item.map(enable);
  return next as T;
}

export const quarantineItems = (items: CollectionItem[]): CollectionItem[] => items.map(setAside);
export const quarantineCollection = <T extends AppCollection>(col: T): T => setAside(col as T & Node);
export const approveItem = (item: CollectionItem): CollectionItem => enable(item);
export const approveCollection = <T extends AppCollection>(col: T): T => enable(col as T & Node);

function enableHeld<T extends Held>(route: T): T {
  const r = restoreRoute(route);
  if (r.apilixPendingScript === undefined) return r;
  const { apilixPendingScript, ...rest } = r;
  return { ...rest, script: both(apilixPendingScript, rest.script) } as unknown as T;
}
function setHeldAside<T extends Held>(route: T): T {
  const r = restoreRoute(route);
  if (!r.script?.trim()) return r;
  const { script, ...rest } = r;
  return { ...rest, apilixPendingScript: both(rest.apilixPendingScript, script) } as unknown as T;
}

export const approveRoutes = (routes: MockRoute[]): MockRoute[] => routes.map(enableHeld);
export const approveFlow = (flow: ApilixFlow): ApilixFlow => mapScripts(flow, enableHeld);
export const quarantineFlow = (flow: ApilixFlow): ApilixFlow => mapScripts(flow, setHeldAside);

/** An imported workspace file: the scripts of its collections, of its mock routes and of its flows. */
export function quarantineWorkspaceData(data: WorkspaceData): WorkspaceData {
  return {
    ...data,
    collections: (data.collections ?? []).map(quarantineCollection),
    mockRoutes: (data.mockRoutes ?? []).map(setHeldAside),
    ...(data.flows ? { flows: readFlows(data.flows).map(quarantineFlow) } : {}),
  };
}

type EditorScripts = { method: string; testScript: string; preRequestScript: string; bodyRaw: string };

/** The MongoDB editor holds its whole configuration as text: enable the script inside it. */
function approveMongoText(text: string): string {
  try {
    const mongodb = JSON.parse(text);
    if (mongodb?.apilixPendingScript === undefined) return text;
    return JSON.stringify(approveItem({ name: '', request: { mongodb } } as unknown as CollectionItem).request!.mongodb, null, 2);
  } catch {
    return text; // being edited: not valid JSON yet
  }
}

/**
 * Bring scripts just enabled into an editor that is already open, or saving it would drop them. `enabled` is the
 * editor state of the enabled item; unsaved edits (`dirty`) are kept.
 */
export function enableInEditor<T extends EditorScripts>(edit: T, enabled: EditorScripts, dirty: boolean): T {
  const join = (mine: string, theirs: string) => (!dirty || !mine.trim() ? theirs : !theirs.trim() || theirs.includes(mine) ? theirs : joined(theirs, mine));
  return {
    ...edit,
    testScript: join(edit.testScript, enabled.testScript),
    preRequestScript: join(edit.preRequestScript, enabled.preRequestScript),
    ...(edit.method === 'MONGO' ? { bodyRaw: approveMongoText(edit.bodyRaw) } : {}),
  };
}

const waitingCode = (held?: Held): string[] => [held?.apilixPendingImport, held?.apilixPendingScript].filter((c): c is string => !!c);

const KINDS: Record<string, string> = { prerequest: 'pre-request', test: 'test' };

/** Everything set aside in a collection (or a list of items), for the review window. */
export function pendingScripts(root: Node, name: string): PendingScript[] {
  const out: PendingScript[] = [];
  const walk = (node: Node, where: string) => {
    for (const e of written(node.apilixPendingEvent)) out.push({ where, kind: KINDS[e.listen] ?? e.listen, code: codeOf(e) });
    for (const code of waitingCode(node.request?.mongodb)) out.push({ where, kind: 'MongoDB', code });
    for (const child of node.item ?? []) walk(child, `${where} › ${child.name}`);
  };
  walk(root, name);
  return out;
}

export const pendingRouteScripts = (routes: MockRoute[]): PendingScript[] =>
  routes.flatMap((r) => waitingCode(r).map((code) => ({ where: `${r.method} ${r.path}`, kind: 'mock route', code })));

export const pendingFlowScripts = (flows: readonly ApilixFlow[]): PendingScript[] => flows.flatMap((f) => {
  const out: PendingScript[] = [];
  for (const n of f.nodes) if (n?.type === 'script' && n.data && typeof n.data === 'object') for (const code of waitingCode(texts(n.data as Held))) out.push({ where: `${f.name} › ${n.label || 'Script'}`, kind: 'flow', code });
  return out;
});

/** Whether every script waiting in `item` is among the ones shown for review. */
export function allReviewed(item: CollectionItem, shown: PendingScript[]): boolean {
  const codes = new Set(shown.map((s) => `${s.kind} ${s.code}`));
  return pendingScripts(item, '').every((s) => codes.has(`${s.kind} ${s.code}`));
}

export const countScripts = (collections: AppCollection[]): number =>
  collections.reduce((n, c) => n + pendingScripts(c, c.info.name).length, 0);
