/**
 * Scripts that come from an imported file are set aside until the user has reviewed them: they move to a separate
 * field that nothing executes (not the app, the runner, the CLI or an agent), and travel with their item when it is
 * moved, copied or synced. Enabling them moves them back. The script sandbox is not a security boundary, so running
 * a stranger's script is running their program.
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

function setAside<T extends Node>(node: T): T {
  const next: Node = { ...node };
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
  const next: Node = { ...node };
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

export const approveRoutes = (routes: MockRoute[]): MockRoute[] => routes.map((r) => {
  if (r.apilixPendingScript === undefined) return r;
  const { apilixPendingScript, ...rest } = r;
  return { ...rest, script: rest.script?.trim() ? rest.script : apilixPendingScript };
});

/** An imported workspace file: the scripts of its collections and of its mock routes. */
export function quarantineWorkspaceData(data: WorkspaceData): WorkspaceData {
  return {
    ...data,
    collections: (data.collections ?? []).map(quarantineCollection),
    mockRoutes: (data.mockRoutes ?? []).map((r) => {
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
    for (const e of node.apilixPendingEvent ?? []) out.push({ where, kind: KINDS[e.listen] ?? e.listen, code: codeOf(e) });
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
