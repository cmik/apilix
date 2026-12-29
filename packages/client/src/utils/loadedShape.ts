import { readFlows } from '@apilix/core/flow-model';
import type { AppCollection, CollectionItem, WorkspaceData } from '../types';
import { normalizeGlobalState } from './globalVariables';

function treeNeedsIds(items: CollectionItem[]): boolean {
  return items.some(item =>
    item.id == null
    || (item.response != null && item.response.some(ex => ex.id == null))
    || (item.item != null && treeNeedsIds(item.item)));
}

/** Gives an id to every item without one. `idFor` receives its place, made from the names above it and its own. */
export function ensureIds(items: CollectionItem[], idFor: (place: string) => string, parent = ''): CollectionItem[] {
  if (!treeNeedsIds(items)) return items;
  const places = placesIn(items, parent);
  return items.map((item, index) => {
    const id = item.id ?? idFor(places[index]);
    return {
      ...item,
      id,
      item: item.item ? ensureIds(item.item, idFor, places[index]) : undefined,
      // Postman examples carry no id; the tree needs one to select, rename and delete them.
      // Derived from the item id + position so it stays stable across re-renders.
      ...(item.response ? { response: item.response.map((ex, i) => ({ ...ex, id: ex.id ?? `${id}:ex${i}` })) } : {}),
    };
  });
}

/** Items of the same name in a folder are told apart by their order. */
function placesIn(items: CollectionItem[], parent: string): string[] {
  const seen = new Map<string, number>();
  return items.map(({ name }) => {
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    return shortHash(`${parent}/${n}/${name}`); // a hash at each level: the place of a deep item stays short
  });
}

function everyItem(collections: AppCollection[], visit: (id: string | undefined, place: string) => void): void {
  const walk = (items: CollectionItem[], parent: string) => {
    const places = placesIn(items, parent);
    items.forEach((item, i) => { visit(item.id, places[i]); if (item.item) walk(item.item, places[i]); });
  };
  collections.forEach(c => walk(c.item ?? [], c._id));
}

/** Not a secret nor a check, only a short name for a place (two FNV-1a passes). */
function shortHash(text: string): string {
  let a = 0x811c9dc5, b = 0x1b873593;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 0x01000193);
    b = Math.imul(b ^ text.charCodeAt(i), 0x5bd1e995);
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

/**
 * Synced data as loading it in the app makes it: no field missing, an id on every item. The remote, the last sync base
 * and the open workspace can then be compared, whoever wrote the remote. An item without an id takes the one of the
 * item at the same place in the first of `alike` that has one (give the sync base before the open workspace, where a
 * rename may have moved the names), else one that depends only on its place: the same at every sync.
 */
export function loadedShape(data: WorkspaceData, ...alike: WorkspaceData[]): WorkspaceData {
  const globals = normalizeGlobalState(data.globalVariables, data.globalVariableMeta);
  const collections = data.collections ?? [];
  let prepared = collections;
  if (collections.some(c => treeNeedsIds(c.item ?? []))) {
    const used = new Set<string>();
    everyItem(collections, id => { if (id != null) used.add(id); });
    const idAt = new Map<string, string>();
    const taken = new Set<string>();
    for (const other of alike) {
      const found: [string, string][] = [];
      everyItem(other.collections ?? [], (id, place) => { if (id != null && !taken.has(id)) found.push([place, id]); });
      for (const [place, id] of found) { taken.add(id); if (!idAt.has(place)) idAt.set(place, id); }
    }
    const idFor = (place: string) => {
      const known = idAt.get(place);
      let id = known !== undefined && !used.has(known) ? known : `sync-${place}`;
      while (used.has(id)) id += '_';
      used.add(id);
      return id;
    };
    prepared = collections.map(c => ({ ...c, item: ensureIds(c.item ?? [], idFor, c._id) }));
  }
  return {
    ...data,
    collections: prepared,
    environments: data.environments ?? [],
    activeEnvironmentId: data.activeEnvironmentId ?? null,
    databases: data.databases ?? [],
    collectionVariables: data.collectionVariables ?? {},
    globalVariables: globals.values,
    globalVariableMeta: globals.meta,
    cookieJar: data.cookieJar ?? {},
    mockCollections: data.mockCollections ?? [],
    mockRoutes: data.mockRoutes ?? [],
    mockPort: data.mockPort ?? 3002,
    responseSchemas: data.responseSchemas ?? [],
    flows: readFlows(data.flows),
  };
}

/** What a remote leaves out (an older version, another tool) is not a deletion: it is as it was at the last sync. */
export function filledFrom(data: WorkspaceData, base: WorkspaceData): WorkspaceData {
  const sent = Object.entries(data).filter(([, value]) => value !== undefined);
  return { ...base, ...Object.fromEntries(sent) } as WorkspaceData;
}

/** Whether the workspace holds anything a pull could overwrite. */
export function hasContent(data: WorkspaceData): boolean {
  const filled = (v: unknown) => Object.keys(v ?? {}).length > 0;
  return [data.collections, data.environments, data.databases, data.globalVariables, data.collectionVariables, data.mockCollections, data.mockRoutes, data.responseSchemas, data.flows].some(filled);
}
