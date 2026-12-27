/**
 * Scripts that come from an imported file, or that sync brings and this computer does not know, are set aside until
 * the user has reviewed them: they move to a separate field that nothing executes (not the app, the runner, the CLI
 * or an agent), and travel with their item when it is moved or copied. Enabling them moves them back. The sandbox
 * limits what a script can reach, but within the apx API it still acts for the user: sends requests, uses databases.
 *
 * Sync: setting a script aside is a choice of this computer, so it never leaves it. The remote, the merge and the
 * comparisons only see the scripts as they were received (`toWire`); `receiveSynced` makes the local copy.
 */
import type { AppCollection, CollectionEvent, CollectionItem, MockRoute, WorkspaceData } from '../types';

export interface PendingScript { where: string; kind: string; code: string }

const codeOf = (e: CollectionEvent): string => {
  const exec = e?.script?.exec;
  return Array.isArray(exec) ? exec.join('\n') : String(exec ?? '');
};
const written = (events: CollectionEvent[] | undefined) => (events ?? []).filter((e) => codeOf(e).trim() !== '');

/** Both lists, one entry per kind. Two scripts of the same kind each keep their own block scope. */
function mergeEvents(first: CollectionEvent[], second: CollectionEvent[]): CollectionEvent[] {
  const out = [...first];
  for (const e of second) {
    const i = out.findIndex((o) => o.listen === e.listen);
    if (i < 0) out.push(e);
    else out[i] = { ...out[i], script: { ...out[i].script, exec: ['{', ...codeOf(out[i]).split('\n'), '}', '{', ...codeOf(e).split('\n'), '}'] } };
  }
  return out;
}

type Node = { event?: CollectionEvent[]; apilixPendingEvent?: CollectionEvent[]; item?: CollectionItem[]; request?: CollectionItem['request'] };

// ─── Sync ───────────────────────────────────────────────────────────────────

/** Puts the scripts a sync set aside back where they were (this node only, always a copy). */
function restoreNode(node: Node): Node {
  const next: Node = { ...node };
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

function restoreRoute<T extends { script?: string; apilixPendingScript?: string; apilixPendingSync?: true }>(route: T): T {
  if (!route.apilixPendingSync) return route;
  const { apilixPendingScript, apilixPendingSync: _mark, ...rest } = route;
  void _mark;
  return { ...rest, script: rest.script?.trim() ? rest.script : apilixPendingScript } as T;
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
  };
}

const eventKey = (e: CollectionEvent) => `event ${codeOf(e)}`;

/** The code of every script that can run in this workspace. */
function runnableScripts(data: WorkspaceData): Set<string> {
  const known = new Set<string>();
  const walk = (node: Node) => {
    for (const e of written(node.event)) known.add(eventKey(e));
    if (node.request?.mongodb?.script) known.add(`mongo ${node.request.mongodb.script}`);
    node.item?.forEach(walk);
  };
  (data.collections ?? []).forEach((c) => walk(c as AppCollection & Node));
  for (const r of data.mockRoutes ?? []) if (r.script) known.add(`mock ${r.script}`);
  return known;
}

/**
 * The local copy of what a sync brought: a script already enabled in `local` (same code, wherever it is) stays
 * enabled, any other one waits for the user's review.
 */
export function receiveSynced(received: WorkspaceData, local: WorkspaceData): WorkspaceData {
  const known = runnableScripts(local);
  const hold = <T extends Node>(node: T): T => {
    const next: Node = { ...node };
    const kinds = new Set(written(next.event).filter((e) => !known.has(eventKey(e))).map((e) => e.listen));
    if (kinds.size) {
      const held = next.event!.flatMap((e, i) => (kinds.has(e.listen) ? [{ ...e, apilixSyncAt: i }] : []));
      const rest = next.event!.filter((e) => !kinds.has(e.listen));
      next.apilixPendingEvent = [...(next.apilixPendingEvent ?? []), ...held];
      if (rest.length) next.event = rest;
      else delete next.event;
    }
    const mongo = next.request?.mongodb;
    if (mongo?.script?.trim() && !known.has(`mongo ${mongo.script}`)) {
      const { script, ...rest } = mongo;
      next.request = { ...next.request!, mongodb: { ...rest, apilixPendingScript: script, apilixPendingSync: true } };
    }
    if (next.item) next.item = next.item.map(hold);
    return next as T;
  };
  const wire = toWire(received);
  return {
    ...wire,
    ...(wire.collections ? { collections: wire.collections.map((c) => hold(c as AppCollection & Node)) } : {}),
    ...(wire.mockRoutes ? { mockRoutes: wire.mockRoutes.map((r) => {
      if (!r.script?.trim() || known.has(`mock ${r.script}`)) return r;
      const { script, ...rest } = r;
      return { ...rest, apilixPendingScript: script, apilixPendingSync: true as const };
    }) } : {}),
  };
}

/** Added to the message of a sync: how many scripts wait for a review in what it brought, '' for none. */
export function pendingAfterSync(data: WorkspaceData): string {
  const n = countScripts(data.collections ?? []) + pendingRouteScripts(data.mockRoutes ?? []).length;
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
    next.request = { ...next.request!, mongodb: { ...rest, apilixPendingScript: script } };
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
    next.request = { ...next.request!, mongodb: { ...rest, script: rest.script?.trim() ? rest.script : apilixPendingScript } };
  }
  if (next.item) next.item = next.item.map(enable);
  return next as T;
}

export const quarantineItems = (items: CollectionItem[]): CollectionItem[] => items.map(setAside);
export const quarantineCollection = <T extends AppCollection>(col: T): T => setAside(col as T & Node);
export const approveItem = (item: CollectionItem): CollectionItem => enable(item);
export const approveCollection = <T extends AppCollection>(col: T): T => enable(col as T & Node);

export const approveRoutes = (routes: MockRoute[]): MockRoute[] => routes.map(restoreRoute).map((r) => {
  if (r.apilixPendingScript === undefined) return r;
  const { apilixPendingScript, ...rest } = r;
  return { ...rest, script: rest.script?.trim() ? rest.script : apilixPendingScript };
});

/** An imported workspace file: the scripts of its collections and of its mock routes. */
export function quarantineWorkspaceData(data: WorkspaceData): WorkspaceData {
  return {
    ...data,
    collections: (data.collections ?? []).map(quarantineCollection),
    mockRoutes: (data.mockRoutes ?? []).map(restoreRoute).map((r) => {
      if (!r.script?.trim()) return r;
      const { script, ...rest } = r;
      return { ...rest, apilixPendingScript: script };
    }),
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
  const join = (mine: string, theirs: string) => (!dirty || !mine.trim() ? theirs : !theirs.trim() || theirs.includes(mine) ? theirs : `${theirs}\n${mine}`);
  return {
    ...edit,
    testScript: join(edit.testScript, enabled.testScript),
    preRequestScript: join(edit.preRequestScript, enabled.preRequestScript),
    ...(edit.method === 'MONGO' ? { bodyRaw: approveMongoText(edit.bodyRaw) } : {}),
  };
}

const KINDS: Record<string, string> = { prerequest: 'pre-request', test: 'test' };

/** Everything set aside in a collection (or a list of items), for the review window. */
export function pendingScripts(root: Node, name: string): PendingScript[] {
  const out: PendingScript[] = [];
  const walk = (node: Node, where: string) => {
    for (const e of written(node.apilixPendingEvent)) out.push({ where, kind: KINDS[e.listen] ?? e.listen, code: codeOf(e) });
    const mongo = node.request?.mongodb?.apilixPendingScript;
    if (mongo) out.push({ where, kind: 'MongoDB', code: mongo });
    for (const child of node.item ?? []) walk(child, `${where} › ${child.name}`);
  };
  walk(root, name);
  return out;
}

export const pendingRouteScripts = (routes: MockRoute[]): PendingScript[] =>
  routes.filter((r) => r.apilixPendingScript).map((r) => ({ where: `${r.method} ${r.path}`, kind: 'mock route', code: r.apilixPendingScript! }));

export const countScripts = (collections: AppCollection[]): number =>
  collections.reduce((n, c) => n + pendingScripts(c, c.info.name).length, 0);
