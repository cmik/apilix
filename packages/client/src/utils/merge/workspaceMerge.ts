/**
 * workspaceMerge — three-way merge engine for WorkspaceData.
 *
 * Consumes base + local + remote snapshots, computes diffs from each side,
 * and produces a `MergeResult` with:
 *  - A merged `WorkspaceData` (auto-resolved where possible, defaulting to
 *    local for conflicts so the merge is never destructive by default).
 *  - A list of `MergeConflictNode` items that require user review.
 *  - An `autoMergedCount`.
 *
 * Conflict taxonomy:
 *  - field-overlap: both sides changed the same field of the same entity
 *  - delete-vs-edit: one side deleted an entity the other modified
 *  - rename-vs-rename: both sides renamed the same entity to different names
 *  - move-vs-edit: one side moved an item, the other edited it
 *  - json-conflict: body merge succeeded as JSON but has key-level conflicts
 *  - json-parse-fallback: body/script merge fell back to line-based diff
 */

import type {
  WorkspaceData,
  ResponseSchema,
  ApilixFlow,
  AppCollection,
  AppEnvironment,
  CollectionItem,
  MockRoute,
  DatabaseConnection,
  GlobalVariableMeta,
  MergeResult,
  MergeConflictNode,
  ConflictDomain,
  ConflictKind,
} from '../../types';
import { flowContent, readFlows } from '@apilix/core/flow-model';
import { diffWorkspace, deepEqual, type EntityChange } from './workspaceDiffer';
import { mergeJson, mergeText } from './textMerge';

// ─── Public API ───────────────────────────────────────────────────────────────

export function mergeWorkspaces(
  base: WorkspaceData,
  local: WorkspaceData,
  remote: WorkspaceData,
): MergeResult {
  const localDiff = diffWorkspace(base, local);
  const remoteDiff = diffWorkspace(base, remote);

  const conflicts: MergeConflictNode[] = [];
  let autoMergedCount = 0;

  // A request moved by one side and edited by the other is followed to its new place. When moves contradict each other
  // (each put its folder in the other's) something would vanish: they are then seen as a deletion and an addition.
  const attempt = (moves: Moves | null) => {
    const found: MergeConflictNode[] = [];
    let auto = 0;
    const collections = mergeCollections(base, local, remote, localDiff, remoteDiff, found, () => auto++, moves);
    return { collections, found, auto };
  };
  const moves = findMoves(base, local, remote);
  let mergedCollections = attempt(moves);
  const kept = idsIn(mergedCollections.collections);
  if ([...moves.local.keys()].some((id) => moves.remote.has(id) && !kept.has(id))) mergedCollections = attempt(null);
  conflicts.push(...mergedCollections.found);
  autoMergedCount += mergedCollections.auto;

  const mergedGlobals = mergeGlobalVariables(
    base.globalVariables,
    base.globalVariableMeta ?? {},
    local.globalVariables,
    local.globalVariableMeta ?? {},
    remote.globalVariables,
    remote.globalVariableMeta ?? {},
    conflicts,
    () => autoMergedCount++,
  );

  const merged: WorkspaceData = {
    ...base,
    collections: mergedCollections.collections,
    environments: mergeEnvironments(base.environments, local.environments, remote.environments, conflicts, () => autoMergedCount++),
    globalVariables: mergedGlobals.values,
    ...(Object.keys(mergedGlobals.meta).length > 0 || base.globalVariableMeta ? { globalVariableMeta: mergedGlobals.meta } : {}),
    collectionVariables: mergeCollectionVars(base.collectionVariables, local.collectionVariables, remote.collectionVariables, conflicts, () => autoMergedCount++),
    mockRoutes: mergeMockRoutes(base.mockRoutes, local.mockRoutes, remote.mockRoutes, localDiff, remoteDiff, conflicts, () => autoMergedCount++),
    mockCollections: mergeEntries(base.mockCollections, local.mockCollections, remote.mockCollections, (c) => c.id),
    mockPort: local.mockPort !== base.mockPort ? local.mockPort : remote.mockPort,
    ...(base.responseSchemas || local.responseSchemas || remote.responseSchemas
      ? { responseSchemas: mergeResponseSchemas(base.responseSchemas ?? [], local.responseSchemas ?? [], remote.responseSchemas ?? base.responseSchemas ?? [], conflicts, () => autoMergedCount++) }
      : {}),
    ...(base.flows || local.flows || remote.flows
      ? { flows: mergeFlows(base.flows ?? [], local.flows ?? base.flows ?? [], remote.flows ?? base.flows ?? [], conflicts, () => autoMergedCount++) }
      : {}),
    ...(local.databases || remote.databases ? { databases: mergeEntries(base.databases, local.databases, remote.databases, (d) => d._id, untested) } : {}),
    ...(local.activeDatabaseId !== undefined ? { activeDatabaseId: local.activeDatabaseId } : {}),
    cookieJar: local.cookieJar, // session-local; don't merge
    activeEnvironmentId: local.activeEnvironmentId,
  };

  return { merged, conflicts, autoMergedCount };
}

// ─── Response schemas ─────────────────────────────────────────────────────────

/** Make schema names unique (case-insensitive) by suffixing " (2)", " (3)"… on later duplicates. */
export function dedupeSchemaNames(schemas: ResponseSchema[]): ResponseSchema[] {
  const used = new Set<string>();
  return schemas.map(pick => {
    let name = pick.name; let n = 2;
    while (used.has(name.toLowerCase())) name = `${pick.name} (${n++})`;
    used.add(name.toLowerCase());
    return name === pick.name ? pick : { ...pick, name };
  });
}

/**
 * Apply a conflict resolution (JSON of the chosen schema, or '' for "deleted") to `data.responseSchemas`.
 * Invalid JSON is ignored. Names are kept unique afterwards.
 */
export function applySchemaResolution(data: WorkspaceData, schemaId: string, value: string): void {
  const list = data.responseSchemas ?? [];
  if (value.trim() === '') {
    data.responseSchemas = list.filter(s => s.id !== schemaId);
    return;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return; }
  if (!parsed || typeof parsed !== 'object' || typeof (parsed as ResponseSchema).name !== 'string' || typeof (parsed as ResponseSchema).schema !== 'object') return;
  const next = { ...(parsed as ResponseSchema), id: schemaId };
  const idx = list.findIndex(s => s.id === schemaId);
  const replaced = idx >= 0 ? list.map(s => (s.id === schemaId ? next : s)) : [...list, next];
  data.responseSchemas = dedupeSchemaNames(replaced);
}

/**
 * Per-id three-way merge. A side that changed a schema wins over an untouched side. When both sides changed the
 * same schema differently (or one deleted it while the other edited it) a conflict is recorded so the user picks
 * local or remote; the merged data keeps the local side meanwhile. Sides are compared on name, description and schema
 * only. A remote without `responseSchemas` (older client) counts as "no change", not as "deleted everything". Names stay unique (case-insensitive).
 */
function mergeResponseSchemas(
  base: ResponseSchema[],
  local: ResponseSchema[],
  remote: ResponseSchema[],
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): ResponseSchema[] {
  // Only user-visible content counts as a change; updatedAt/version/history differ on every save.
  const key = (s: ResponseSchema | undefined) => (s ? JSON.stringify([s.name, s.description ?? '', s.schema]) : undefined);
  return dedupeSchemaNames(mergeById('responseSchema', base, local, remote, (x, y) => key(x) === key(y), conflicts, onAuto));
}

/** The same for flows. Where the blocks stand on the canvas is not a change worth a conflict. */
function mergeFlows(base: ApilixFlow[], local: ApilixFlow[], remote: ApilixFlow[], conflicts: MergeConflictNode[], onAuto: () => void): ApilixFlow[] {
  return mergeById('flow', readFlows(base), readFlows(local), readFlows(remote), (x, y) => deepEqual(x && flowContent(x), y && flowContent(y)), conflicts, onAuto);
}

/** Apply the choice made for a flow (its JSON, or '' for "deleted"). A text that is not a flow changes nothing. */
export function applyFlowResolution(data: WorkspaceData, flowId: string, value: string): void {
  const list = data.flows ?? [];
  if (value.trim() === '') { data.flows = list.filter(f => f.id !== flowId); return; }
  const [next] = readFlows([parseJson(value)]);
  if (!next) return;
  const flow = { ...next, id: flowId };
  data.flows = list.some(f => f.id === flowId) ? list.map(f => (f.id === flowId ? flow : f)) : [...list, flow];
}

function mergeById<T extends { id: string; name: string }>(
  domain: ConflictDomain,
  base: T[],
  local: T[],
  remote: T[],
  same: (a: T | undefined, b: T | undefined) => boolean,
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): T[] {
  const baseMap = new Map(base.map(s => [s.id, s]));
  const localMap = new Map(local.map(s => [s.id, s]));
  const remoteMap = new Map(remote.map(s => [s.id, s]));
  const ids = [...new Set([...local.map(s => s.id), ...remote.map(s => s.id), ...base.map(s => s.id)])];
  const out: T[] = [];
  for (const id of ids) {
    const b = baseMap.get(id); const l = localMap.get(id); const r = remoteMap.get(id);
    const lChanged = !same(l, b);
    const rChanged = !same(r, b);
    let pick: T | undefined;
    if (!lChanged && !rChanged) pick = deepEqual(l, b) ? r : l;
    else if (lChanged && !rChanged) { pick = l; onAuto(); }
    else if (!lChanged && rChanged) { pick = r; onAuto(); }
    else if (same(l, r)) pick = l;
    else {
      // Both sides changed it differently (edit/edit, add/add with the same id, or delete-vs-edit).
      pick = l ?? r; // deleted here, edited there: nothing is lost before the user decides
      const kind: ConflictKind = !l || !r ? 'delete-vs-edit' : 'field-overlap';
      conflicts.push(makeConflict(id, domain, kind, (l ?? r)!.name, b, l, r));
    }
    if (pick) out.push(pick);
  }
  return out;
}

// ─── Collections ──────────────────────────────────────────────────────────────

function mergeCollections(
  base: WorkspaceData,
  local: WorkspaceData,
  remote: WorkspaceData,
  localDiff: ReturnType<typeof diffWorkspace>,
  remoteDiff: ReturnType<typeof diffWorkspace>,
  conflicts: MergeConflictNode[],
  onAuto: () => void,
  moves: Moves | null,
): AppCollection[] {
  const baseMap = new Map(base.collections.map(c => [c._id, c]));
  const localMap = new Map(local.collections.map(c => [c._id, c]));
  const remoteMap = new Map(remote.collections.map(c => [c._id, c]));

  const changes: Changes = { local: indexById(localDiff.requests), remote: indexById(remoteDiff.requests), moves };

  const allIds = new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()]);
  const result: AppCollection[] = [];

  for (const id of allIds) {
    const b = baseMap.get(id);
    const l = localMap.get(id);
    const r = remoteMap.get(id);

    // Both deleted
    if (!l && !r) continue;
    // Only remote has it (added)
    if (!l && !b && r) {
      result.push({ ...r, item: mergeItems([], [], r.item ?? [], [r.info.name], id, changes, conflicts, onAuto) });
      onAuto();
      continue;
    }
    // Only local has it (added)
    if (l && !b && !r) {
      result.push({ ...l, item: mergeItems([], l.item ?? [], [], [l.info.name], id, changes, conflicts, onAuto) });
      onAuto();
      continue;
    }
    // Remote deleted, local kept
    if (l && b && !r) {
      if (!deepEqual(b, l)) {
        // delete-vs-edit: keep local, record conflict
        const kept = { ...l, item: mergeItems([], l.item ?? [], [], [l.info.name], id, changes, conflicts, onAuto) };
        result.push(kept);
        conflicts.push(makeConflict(id, 'collection', 'delete-vs-edit', l.info.name, b, kept, null));
      } else {
        onAuto(); // remote deletion wins
      }
      continue;
    }
    // Local deleted, remote kept
    if (!l && b && r) {
      if (!deepEqual(b, r)) {
        const kept = { ...r, item: mergeItems([], [], r.item ?? [], [r.info.name], id, changes, conflicts, onAuto) };
        result.push(kept);
        conflicts.push(makeConflict(id, 'collection', 'delete-vs-edit', r.info.name, b, null, kept));
      } else {
        onAuto(); // local deletion wins
      }
      continue;
    }

    if (!l || !r) continue; // guard

    // Both present — merge top-level collection metadata
    const merged = mergeCollectionShape(b ?? null, l, r, conflicts, onAuto);
    // Merge items within the collection
    merged.item = mergeItems(
      b?.item ?? [],
      l.item ?? [],
      r.item ?? [],
      [l.info.name],
      id,
      changes,
      conflicts,
      onAuto,
    );
    result.push(merged);
  }

  return arrange(result, base.collections, local.collections, remote.collections, (c) => c._id);
}

function mergeCollectionShape(
  b: AppCollection | null,
  l: AppCollection,
  r: AppCollection,
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): AppCollection {
  const at: Place = { id: l._id, domain: 'collection', label: l.info.name, conflicts, onAuto };
  const merged = mergeFields(b ?? undefined, l, r, ['_id', 'item', 'info', 'event'], '', at);
  merged.info = mergeFields(b?.info, l.info, r.info, [], 'info.', at);
  mergeScripts(b?.event, l.event, r.event, merged, at);
  return merged;
}

// ─── Moved items ─────────────────────────────────────────────────────────────

type Placed = Map<string, { item: CollectionItem; parent: string }>;
interface Moves { base: Placed; local: Placed; remote: Placed; ids: { base: Set<string>; local: Set<string>; remote: Set<string> } }
interface Changes { local: Map<string, EntityChange<CollectionItem>>; remote: Map<string, EntityChange<CollectionItem>>; moves: Moves | null }

/** Every folder and request by id, with the id of what holds it. An id used twice says nothing: it is left out. */
function placesOf(collections: AppCollection[]): Placed {
  const out: Placed = new Map();
  const twice = new Set<string>();
  const walk = (items: CollectionItem[], parent: string) => {
    for (const item of items) {
      if (item.id) {
        if (out.has(item.id)) twice.add(item.id);
        out.set(item.id, { item, parent });
      }
      if (item.item) walk(item.item, item.id ?? item.name);
    }
  };
  for (const c of collections) walk(c.item ?? [], c._id);
  for (const id of twice) out.delete(id);
  return out;
}

function idsIn(collections: AppCollection[]): Set<string> {
  const out = new Set(collections.map((c) => c._id));
  const walk = (items: CollectionItem[]) => { for (const i of items) { if (i.id) out.add(i.id); if (i.item) walk(i.item); } };
  for (const c of collections) walk(c.item ?? []);
  return out;
}

const findMoves = (base: WorkspaceData, local: WorkspaceData, remote: WorkspaceData): Moves =>
  ({ base: placesOf(base.collections), local: placesOf(local.collections), remote: placesOf(remote.collections), ids: { base: idsIn(base.collections), local: idsIn(local.collections), remote: idsIn(remote.collections) } });

/** Where an item both sides have goes: the one place of the result. */
function homeOf(b: string | undefined, l: string, r: string, { ids }: Moves): string {
  const local = b === undefined || l !== b; // nobody knows who moved it: local's place
  const [home, other] = local ? [l, r] : [r, l];
  // not into something the other side deleted: that choice is still to be made, and would take the item with it
  const deleted = ids.base.has(home) && !(local ? ids.remote : ids.local).has(home);
  return deleted ? other : home;
}

/**
 * The order of the side that changed it (local when both did). What only the other side has goes after the entry it
 * follows there.
 */
function arrange<T>(result: T[], base: T[], local: T[], remote: T[], keyOf: (entry: T) => string): T[] {
  const byKey = new Map(result.map((e) => [keyOf(e), e]));
  if (byKey.size !== result.length) return result;
  const [b, l, r] = [base, local, remote].map((list) => [...new Set(list.map(keyOf))]);
  const inAll = (key: string) => b.includes(key) && l.includes(key) && r.includes(key);
  const [bo, lo, ro] = [b, l, r].map((keys) => keys.filter(inAll).join('\n'));
  const [first, second] = lo === bo && ro !== bo ? [r, l] : [l, r];
  const order = first.filter((key) => byKey.has(key));
  second.forEach((key, i) => {
    if (!byKey.has(key) || order.includes(key)) return;
    const before = second.slice(0, i).reverse().find((k) => order.includes(k));
    order.splice(before === undefined ? 0 : order.indexOf(before) + 1, 0, key);
  });
  const placed = new Set(order);
  return [...order.map((key) => byKey.get(key)!), ...result.filter((e) => !placed.has(keyOf(e)))];
}

/** A connection without the result of its last test, which is not a change of the connection. */
export const untested = ({ lastTestedAt: _at, testStatus: _status, testError: _error, ...rest }: DatabaseConnection) => { void [_at, _status, _error]; return rest; };

/** Whole entries (database connections, mock collections): the side that changed one wins, and local when both did. */
function mergeEntries<T>(base: T[] | undefined, local: T[] | undefined, remote: T[] | undefined, idOf: (entry: T) => string, content: (entry: T) => unknown = (e) => e): T[] {
  const [b, l, r] = [base, local, remote].map((list) => new Map((list ?? []).map((e) => [idOf(e), e])));
  const out: T[] = [];
  for (const id of new Set([...l.keys(), ...r.keys()])) {
    const [bv, lv, rv] = [b.get(id), l.get(id), r.get(id)];
    // a list the other side never sent (older version) deletes nothing
    const same = (x?: T, y?: T) => deepEqual(x && content(x), y && content(y));
    const pick = !remote || same(rv, bv) ? lv : !local || same(lv, bv) ? rv : lv ?? rv;
    if (pick) out.push(pick);
  }
  return out;
}

// ─── Items (recursive) ───────────────────────────────────────────────────────

function mergeItems(
  base: CollectionItem[],
  local: CollectionItem[],
  remote: CollectionItem[],
  path: string[],
  parent: string,
  changes: Changes,
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): CollectionItem[] {
  const baseMap = new Map(base.map(i => [i.id ?? i.name, i]));
  const localMap = new Map(local.map(i => [i.id ?? i.name, i]));
  const remoteMap = new Map(remote.map(i => [i.id ?? i.name, i]));

  const keyOf = (i: CollectionItem) => i.id ?? i.name;
  const ordered: CollectionItem[] = [];
  const seen = new Set<string>();

  const processItem = (key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);

    let b = baseMap.get(key);
    let l = localMap.get(key);
    let r = remoteMap.get(key);

    if (!l && !r) return; // both deleted
    const place = { b: changes.moves?.base.get(key), l: changes.moves?.local.get(key), r: changes.moves?.remote.get(key) };
    if (changes.moves && place.l && place.r) {
      if (homeOf(place.b?.parent, place.l.parent, place.r.parent, changes.moves) !== parent) { onAuto(); return; }
      b = place.b?.item; l = place.l.item; r = place.r.item;
    }
    if ((l && !b && !r) || (r && !b && !l)) { // added by one side
      const one = (l ?? r)!;
      const added = one.item ? { ...one, item: mergeItems([], l?.item ?? [], r?.item ?? [], [...path, one.name], key, changes, conflicts, onAuto) } : one;
      ordered.push(added);
      const from = place.b;
      if (from && from.parent !== parent && !(l ? place.r : place.l)) { // moved here, deleted there
        conflicts.push(makeConflict(key, 'request', 'delete-vs-edit', added.name, from.item, l ? added : null, l ? null : added, path));
      } else onAuto();
      return;
    }

    const lc = changes.local.get(key);
    const rc = changes.remote.get(key);

    // delete-vs-edit
    // what is kept leaves out the items that now live elsewhere
    const whole = (item: CollectionItem, side: 'l' | 'r'): CollectionItem => (item.item
      ? { ...item, item: mergeItems([], side === 'l' ? item.item : [], side === 'r' ? item.item : [], [...path, item.name], key, changes, conflicts, onAuto) }
      : item);
    if (!l && b && r && rc?.kind === 'modified') {
      const kept = whole(r, 'r');
      ordered.push(kept);
      conflicts.push(makeConflict(key, 'request', 'delete-vs-edit', r.name, b, null, kept, path));
      return;
    }
    if (!r && b && l && lc?.kind === 'modified') {
      const kept = whole(l, 'l');
      ordered.push(kept);
      conflicts.push(makeConflict(key, 'request', 'delete-vs-edit', l.name, b, kept, null, path));
      return;
    }
    if (!l || !r) { onAuto(); return; } // clean deletion by one side

    // Both present — merge request/folder
    const isFolder = Boolean(l.item);
    if (isFolder) {
      const at: Place = { id: key, domain: 'request', label: l.name, path, conflicts, onAuto };
      const mergedFolder = mergeFields(b, l, r, ['id', 'item', 'event', 'request'], '', at);
      mergeScripts(b?.event, l.event, r.event, mergedFolder, at);
      mergedFolder.item = mergeItems(b?.item ?? [], l.item ?? [], r.item ?? [], [...path, l.name], key, changes, conflicts, onAuto);
      ordered.push(mergedFolder);
    } else {
      const mergedItem = mergeRequestItem(b ?? null, l, r, path, conflicts, onAuto);
      ordered.push(mergedItem);
    }
  };

  // Process local items first (preserve local order)
  for (const item of local) {
    processItem(item.id ?? item.name);
  }
  // Then remote additions not seen yet
  for (const item of remote) {
    const key = item.id ?? item.name;
    if (!localMap.has(key)) {
      processItem(key);
    }
  }

  return arrange(ordered, base, local, remote, keyOf);
}

function mergeRequestItem(
  b: CollectionItem | null,
  l: CollectionItem,
  r: CollectionItem,
  path: string[],
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): CollectionItem {
  if (b && deepEqual(b, l)) {
    if (!deepEqual(l, r)) onAuto();
    return r;
  }
  const at: Place = { id: l.id ?? l.name, domain: 'request', label: l.name, path, conflicts, onAuto };
  const merged = mergeFields(b ?? undefined, l, r, ['id', 'event', 'request'], '', at);
  mergeScripts(b?.event, l.event, r.event, merged, at);
  if (!l.request || !r.request) {
    merged.request = l.request ?? r.request;
    return merged;
  }
  merged.request = mergeFields(b?.request, l.request, r.request, ['header', 'body'], 'request.', at);
  const header = mergeHeaders(b?.request?.header, l.request.header, r.request.header, at);
  if (header) merged.request.header = header;
  else delete merged.request.header;
  const body = mergeBody(b?.request?.body, l.request.body, r.request.body, at);
  if (body) merged.request.body = body;
  else delete merged.request.body;
  return merged;
}

// ─── Fields of a collection, a folder or a request ───────────────────────────

/** Where a merge is, for the conflicts it records. */
interface Place {
  id: string;
  domain: 'collection' | 'request';
  label: string;
  path?: string[];
  conflicts: MergeConflictNode[];
  onAuto: () => void;
}

type Loose = Record<string, unknown>;
const isPlain = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Without what the editor adds when it saves an untouched request: empty texts, lists and objects. */
function significant(value: unknown): unknown {
  if (Array.isArray(value)) return value.length ? value.map((v) => significant(v) ?? null) : undefined;
  if (isPlain(value)) {
    const entries = Object.entries(value).map(([k, v]) => [k, significant(v)] as const).filter(([, v]) => v !== undefined);
    return entries.length ? Object.fromEntries(entries) : undefined;
  }
  return value === '' || value === null ? undefined : value;
}

/** An address is its text and its path variables: a saved request drops the parts Postman derives from the text. */
const addressOf = (url: unknown) => (typeof url === 'string' ? { raw: url } : isPlain(url) && url.raw
  ? { raw: url.raw, variable: url.variable, off: Array.isArray(url.query) ? url.query.filter((q) => q?.disabled) : [] }
  : url);
const same = (key: string, a: unknown, b: unknown) => (key === 'url'
  ? deepEqual(significant(addressOf(a)), significant(addressOf(b)))
  : deepEqual(significant(a), significant(b)));

/** Settings made of independent fields: two people can each change one. */
const NESTED = new Set(['mongodb', 'grpc', 'sql', 'database', 'requestSettings', 'apilix']);
/** Shown and edited as they are in the conflict window; every other field is JSON. */
const TEXT_FIELD = /(^|\.)(name|description|method|script)$/;
/** Nothing works without them: they cannot be emptied. */
const REQUIRED_FIELD = /^((info\.)?name|request\.method)$/;
const show = (field: string, value: unknown): string => (value === undefined ? '' : TEXT_FIELD.test(field) && typeof value === 'string' ? value : JSON.stringify(value, null, 2));

function fieldConflict(field: string, b: unknown, l: unknown, r: unknown, at: Place): void {
  at.conflicts.push({
    id: `${at.id}#field:${field}`,
    domain: at.domain,
    kind: /^(info\.)?name$/.test(field) ? 'rename-vs-rename' : 'field-overlap',
    label: `${at.label} — ${field.replace(/^(request|info)\./, '')}`,
    path: at.path,
    base: b === undefined ? null : show(field, b),
    local: show(field, l),
    remote: show(field, r),
  });
}

/** Takes each field from the side that changed it. Changed on both sides: a conflict, and the local value meanwhile. */
function mergeFields<T extends object>(b: T | undefined, l: T, r: T, skip: string[], prefix: string, at: Place): T {
  const [base, local, remote] = [(b ?? {}) as Loose, l as Loose, r as Loose];
  const merged: Loose = { ...local };
  for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    if (skip.includes(key) || key === '__proto__') continue;
    const [bv, lv, rv] = [base[key], local[key], remote[key]];
    if (deepEqual(lv, bv)) { // untouched here: exactly what the remote has, or the difference would later pass for an edit
      if (deepEqual(lv, rv)) continue;
      if (rv === undefined) delete merged[key];
      else merged[key] = rv;
      at.onAuto();
    } else if (same(key, lv, rv) || same(key, rv, bv)) {
      if (!same(key, lv, rv)) at.onAuto();
    } else if (same(key, lv, bv)) {
      if (rv === undefined) delete merged[key];
      else merged[key] = rv;
      at.onAuto();
    } else if (NESTED.has(key) && isPlain(lv) && isPlain(rv)) {
      merged[key] = mergeFields(isPlain(bv) ? bv : undefined, lv, rv, [], `${prefix}${key}.`, at);
    } else {
      fieldConflict(prefix + key, bv, lv, rv, at);
    }
  }
  return merged as T;
}

type Events = CollectionItem['event'];

function mergeScripts(b: Events, l: Events, r: Events, merged: { event?: Events }, at: Place): void {
  if (deepEqual(b, l)) {
    if (deepEqual(l, r)) return;
    if (r) merged.event = r;
    else delete merged.event;
    at.onAuto();
    return;
  }
  for (const listen of ['prerequest', 'test'] as const) {
    const [bScript, lScript, rScript] = [b, l, r].map((e) => scriptExec(e, listen));
    if (lScript === rScript) continue;
    if (bScript === rScript) {
      at.onAuto(); // only local changed: already in merged
      continue;
    }
    const text = bScript === lScript ? rScript : mergedText(bScript, lScript, rScript);
    if (text !== null) {
      merged.event = setScript(merged.event, listen, text);
      at.onAuto();
      continue;
    }
    at.conflicts.push({ id: `${at.id}#script:${listen}`, domain: at.domain, kind: 'field-overlap', label: `${at.label} — ${listen} script`, path: at.path, base: bScript || null, local: lScript, remote: rScript });
  }
}

/** Null when there is nothing to start from, or when both sides changed the same lines. */
function mergedText(b: string, l: string, r: string): string | null {
  if (!b) return l && r ? null : l || r;
  const result = mergeText(b, l, r);
  return result.autoMerged ? result.text : null;
}

type Body = NonNullable<CollectionItem['request']>['body'];

function mergeBody(b: Body, l: Body, r: Body, at: Place): Body {
  if (same('body', l, r)) return l;
  if (same('body', r, b)) { at.onAuto(); return l; }
  if (same('body', l, b)) { at.onAuto(); return r; }
  if (!b || !l || !r || [b, l, r].some((v) => v.mode !== 'raw')) {
    fieldConflict('request.body', b, l, r, at);
    return l;
  }
  const merged = mergeFields(b, l, r, ['raw'], 'request.body.', at);
  const [bRaw, lRaw, rRaw] = [b.raw ?? '', l.raw ?? '', r.raw ?? ''];
  if (lRaw === rRaw || rRaw === bRaw) return merged;
  if (lRaw === bRaw) { at.onAuto(); return { ...merged, raw: rRaw }; }
  const jsonResult = mergeJson(bRaw, lRaw, rRaw);
  const textResult = jsonResult ?? mergeText(bRaw, lRaw, rRaw);
  if (textResult.autoMerged) { at.onAuto(); return { ...merged, raw: textResult.text }; }
  // Field overlap in body — use local for now, record conflict
  at.conflicts.push({
    id: `${at.id}#body`,
    domain: at.domain,
    kind: jsonResult ? 'json-conflict' : (textResult.hunks.length ? 'json-parse-fallback' : 'field-overlap'),
    label: `${at.label} — body`,
    path: at.path,
    base: bRaw || null,
    local: lRaw,
    remote: rRaw,
  });
  return merged;
}

type Headers = NonNullable<CollectionItem['request']>['header'];

/** By name while each name appears once; a repeated name (or the same header changed on both sides) is a conflict. */
function mergeHeaders(b: Headers, l: Headers, r: Headers, at: Place): Headers {
  if (same('header', l, r)) return l;
  if (same('header', r, b)) { at.onAuto(); return l; }
  if (same('header', l, b)) { at.onAuto(); return r; }
  const lists = [b, l, r].map((h) => (Array.isArray(h) ? h : []));
  const [bMap, lMap, rMap] = lists.map((h) => new Map(h.map((row) => [row.key, row])));
  const out: NonNullable<Headers> = [];
  let clash = lists.some((h) => new Set(h.map((row) => row.key)).size !== h.length);
  for (const key of new Set([...lMap.keys(), ...rMap.keys()])) {
    const [bv, lv, rv] = [bMap.get(key), lMap.get(key), rMap.get(key)];
    const pick = same('', lv, rv) || same('', rv, bv) ? lv : same('', lv, bv) ? rv : (clash = true, lv);
    if (pick) out.push(pick);
  }
  if (clash) { fieldConflict('request.header', b, l, r, at); return l; }
  at.onAuto();
  return out;
}

/**
 * Apply the user's choice for a conflict of a collection, a folder or a request. `value` is the text of the conflict
 * window; one that cannot be read (invalid JSON) changes nothing. `explicit`: chosen, not the default.
 */
export function applyNodeResolution(data: WorkspaceData, conflict: MergeConflictNode, value: string, explicit = true): void {
  const cut = conflict.id.lastIndexOf('#');
  const part = cut < 0 ? '' : conflict.id.slice(cut + 1);
  const field = part.startsWith('field:') ? part.slice('field:'.length) : null;
  const known = field !== null || part === 'body' || part.startsWith('script:');
  const id = known ? conflict.id.slice(0, cut) : conflict.id;
  const found = findNode(data, conflict.domain, id);
  if (!found) return;
  const { list, index } = found;
  const node = list[index] as AppCollection & CollectionItem;
  if (!known) {
    // the whole collection or request: deleted on one side, edited on the other
    // with contradictory moves the id can be there twice: which one is meant is unknown, so both stay
    if (value.trim() === '') { if (explicit && conflict.kind === 'delete-vs-edit' && (conflict.domain === 'collection' || placesOf(data.collections).has(id) || !node.id)) list.splice(index, 1); return; }
    const parsed = parseJson(value);
    if (isPlain(parsed)) list[index] = parsed as unknown as typeof node;
  } else if (part === 'body') {
    if (node.request) node.request.body = { ...(node.request.body ?? { mode: 'raw' }), raw: value };
  } else if (field === null) {
    node.event = setScript(node.event, part.slice('script:'.length) as 'prerequest' | 'test', value);
  } else {
    const keys = field.split('.');
    const last = keys.pop()!;
    let target = node as unknown as Loose;
    for (const key of keys) {
      if (!Object.hasOwn(target, key) || !isPlain(target[key])) return;
      target = target[key] as Loose;
    }
    if (value === '') { if (!REQUIRED_FIELD.test(field)) delete target[last]; }
    else {
      const next = TEXT_FIELD.test(field) ? value : parseJson(value);
      if (next !== undefined) target[last] = next;
    }
  }
}

/** Why a text typed for a conflict cannot be used, or null. */
export function resolutionError(conflict: MergeConflictNode, value: string): string | null {
  const part = conflict.id.includes('#') ? conflict.id.slice(conflict.id.lastIndexOf('#') + 1) : '';
  const node = conflict.domain === 'request' || conflict.domain === 'collection';
  if (node && part.startsWith('field:')) {
    const field = part.slice('field:'.length);
    if (REQUIRED_FIELD.test(field)) return value.trim() ? null : 'This cannot be empty.';
    if (TEXT_FIELD.test(field)) return null;
  } else if (conflict.domain === 'environment' && conflict.kind === 'rename-vs-rename') {
    return value.trim() ? null : 'This cannot be empty.';
  } else if (conflict.domain === 'collectionVariables' || (conflict.domain === 'environment' && part) || (node && (part === 'body' || part.startsWith('script:')))
    || (conflict.domain === 'globalVariables' && !conflict.id.startsWith('global-meta#'))) {
    return null; // plain text
  }
  // an empty text removes a field; for a whole entry it means the deletion one side made
  if (value.trim() === '') return part.startsWith('field:') || conflict.kind === 'delete-vs-edit' ? null : 'This cannot be empty.';
  const parsed = parseJson(value);
  if (parsed === undefined) return 'This is not valid JSON.';
  return conflict.domain === 'flow' && readFlows([parsed]).length === 0 ? 'This is not a flow: it needs an id, a name, nodes and edges.' : null;
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

function findNode(data: WorkspaceData, domain: ConflictDomain, id: string): { list: unknown[]; index: number } | null {
  if (domain === 'collection') {
    const index = data.collections.findIndex((c) => c._id === id);
    return index < 0 ? null : { list: data.collections, index };
  }
  const walk = (list: CollectionItem[]): { list: unknown[]; index: number } | null => {
    for (let index = 0; index < list.length; index++) {
      if ((list[index].id ?? list[index].name) === id) return { list, index };
      const below = list[index].item && walk(list[index].item!);
      if (below) return below;
    }
    return null;
  };
  for (const c of data.collections) {
    const found = walk(c.item ?? []);
    if (found) return found;
  }
  return null;
}

// ─── Environments ─────────────────────────────────────────────────────────────

function mergeEnvironments(
  base: AppEnvironment[],
  local: AppEnvironment[],
  remote: AppEnvironment[],
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): AppEnvironment[] {
  const baseMap = new Map(base.map(e => [e._id, e]));
  const localMap = new Map(local.map(e => [e._id, e]));
  const remoteMap = new Map(remote.map(e => [e._id, e]));

  const allIds = new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()]);
  const result: AppEnvironment[] = [];

  for (const id of allIds) {
    const b = baseMap.get(id);
    const l = localMap.get(id);
    const r = remoteMap.get(id);

    if (!l && !r) continue;
    if (!l && !b && r) { result.push(r); onAuto(); continue; }
    if (l && !b && !r) { result.push(l); onAuto(); continue; }

    if (!l && b && r) {
      if (!deepEqual(b, r)) {
        result.push(r);
        conflicts.push(makeConflict(id, 'environment', 'delete-vs-edit', r.name, b, null, r));
      } else { onAuto(); }
      continue;
    }
    if (!r && b && l) {
      if (!deepEqual(b, l)) {
        result.push(l);
        conflicts.push(makeConflict(id, 'environment', 'delete-vs-edit', l.name, b, l, null));
      } else { onAuto(); }
      continue;
    }

    if (!l || !r) continue;

    const mergedEnv: AppEnvironment = { ...l };

    if (l.name !== r.name && r.name !== b?.name) {
      if (l.name === b?.name) { mergedEnv.name = r.name; onAuto(); }
      else conflicts.push(makeConflict(`${ENV_NAME}${id}`, 'environment', 'rename-vs-rename', l.name, b?.name, l.name, r.name));
    }

    const values = mergeRows(id, b?.values, l.values, r.values, mergedEnv.name, conflicts, onAuto);
    if (values) mergedEnv.values = values;
    else {
      // the same variable twice: it cannot be merged by name, so the whole list is one choice
      conflicts.push(makeConflict(id, 'environment', 'field-overlap', l.name, b, mergedEnv, { ...r, name: mergedEnv.name }));
    }
    result.push(mergedEnv);
  }

  return arrange(result, base, local, remote, (e) => e._id);
}

/** Before the id of an environment: the conflict is about its name, not about the whole of it. */
export const ENV_NAME = 'name:';
/** What the conflict window shows, and gives back, for a variable one side deleted: an empty text is a value. */
export const DELETED = '‹deleted›';

type Rows = AppEnvironment['values'];

/** Null when a name appears twice on a side and both sides changed the list. A row secret on one side stays secret. */
function mergeRows(envId: string, b: Rows | undefined, l: Rows, r: Rows, envName: string, conflicts: MergeConflictNode[], onAuto: () => void): Rows | null {
  if (deepEqual(l, r) || deepEqual(r, b)) return l;
  const secretIn = (...rows: Array<Rows[number] | undefined>) => (rows.some((row) => row?.secret) ? { secret: true } : {});
  const twice = [b ?? [], l, r].some((rows) => new Set(rows.map((v) => v.key)).size !== rows.length);
  if (twice) {
    if (!deepEqual(l, b)) return null;
    onAuto();
    const hidden = new Set(l.filter((v) => v.secret).map((v) => v.key));
    return r.map((v) => (hidden.has(v.key) ? { ...v, secret: true } : v));
  }
  const [bRows, lRows, rRows] = [b ?? [], l, r].map((rows) => new Map(rows.map((v) => [v.key, v])));
  const out: Rows = [];
  for (const key of new Set([...lRows.keys(), ...rRows.keys()])) {
    const [bRow, lRow, rRow] = [bRows.get(key), lRows.get(key), rRows.get(key)];
    if (deepEqual(lRow, rRow) || deepEqual(rRow, bRow)) {
      if (lRow) out.push({ ...lRow, ...secretIn(lRow, rRow) });
      if (!deepEqual(lRow, rRow)) onAuto();
    } else if (deepEqual(lRow, bRow)) {
      if (rRow) out.push({ ...rRow, ...secretIn(lRow, rRow) });
      onAuto();
    } else if (!lRow || !rRow) {
      // deleted on one side, changed on the other: kept until the user decides
      out.push((lRow ?? rRow)!);
      conflicts.push({ id: `${envId}#${key}`, domain: 'environment', kind: 'delete-vs-edit', label: `${envName} — ${key}`, base: bRow?.value ?? null, local: lRow?.value ?? DELETED, remote: rRow?.value ?? DELETED });
    } else {
      const row = { ...lRow, ...secretIn(lRow, rRow) };
      // off on one side only: the side that switched it, or off when nobody knows
      if (lRow.enabled !== rRow.enabled) row.enabled = bRow ? (lRow.enabled === bRow.enabled ? rRow.enabled : lRow.enabled) : false;
      if (lRow.value !== rRow.value && rRow.value !== bRow?.value) {
        if (lRow.value === bRow?.value) row.value = rRow.value;
        else conflicts.push({ id: `${envId}#${key}`, domain: 'environment', kind: 'field-overlap', label: `${envName} — ${key}`, base: bRow?.value ?? null, local: lRow.value, remote: rRow.value });
      }
      out.push(row);
      onAuto();
    }
  }
  return out;
}

// ─── Global variables ─────────────────────────────────────────────────────────

function mergeGlobalVariables(
  baseValues: Record<string, string>,
  baseMeta: Record<string, GlobalVariableMeta>,
  localValues: Record<string, string>,
  localMeta: Record<string, GlobalVariableMeta>,
  remoteValues: Record<string, string>,
  remoteMeta: Record<string, GlobalVariableMeta>,
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): { values: Record<string, string>; meta: Record<string, GlobalVariableMeta> } {
  const mergedValues = mergeFlatRecord(
    'global',
    'globalVariables',
    baseValues,
    localValues,
    remoteValues,
    conflicts,
    onAuto,
  );

  const mergedMeta = mergeFlatMetaRecord(
    baseMeta,
    localMeta,
    remoteMeta,
    conflicts,
    onAuto,
  );

  const prunedMeta: Record<string, GlobalVariableMeta> = {};
  for (const key of Object.keys(mergedValues)) {
    // a variable only one side still has keeps the flags of that side (secret above all)
    const owner = !Object.hasOwn(localValues, key) ? remoteMeta : !Object.hasOwn(remoteValues, key) ? localMeta : mergedMeta;
    if (Object.hasOwn(owner, key) && Object.keys(owner[key]).length > 0) {
      prunedMeta[key] = owner[key];
    }
  }

  return { values: mergedValues, meta: prunedMeta };
}

function mergeFlatRecord(
  id: string,
  domain: ConflictDomain,
  base: Record<string, string>,
  local: Record<string, string>,
  remote: Record<string, string>,
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): Record<string, string> {
  const merged: Record<string, string> = { ...local };
  const allKeys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);

  for (const key of allKeys) {
    const [b, l, r] = [base, local, remote].map((record) => (Object.hasOwn(record, key) ? record[key] : undefined));
    const lChanged = l !== b;
    const rChanged = r !== b;

    if (!lChanged && !rChanged) {
      if (l !== undefined) merged[key] = l; else delete merged[key];
    } else if (lChanged && !rChanged) {
      if (l !== undefined) merged[key] = l; else delete merged[key];
      onAuto();
    } else if (!lChanged && rChanged) {
      if (r !== undefined) merged[key] = r; else delete merged[key];
      onAuto();
    } else {
      if (l === r) {
        if (l !== undefined) merged[key] = l; else delete merged[key];
        onAuto();
      } else {
        // deleted on one side, changed on the other: kept until the user decides
        merged[key] = (l ?? r)!;
        conflicts.push({
          id: `${id}#${key}`,
          domain,
          kind: l === undefined || r === undefined ? 'delete-vs-edit' : 'field-overlap',
          label: `${key}`,
          base: b ?? null,
          local: l ?? DELETED,
          remote: r ?? DELETED,
        });
      }
    }
  }

  return merged;
}

function mergeFlatMetaRecord(
  base: Record<string, GlobalVariableMeta>,
  local: Record<string, GlobalVariableMeta>,
  remote: Record<string, GlobalVariableMeta>,
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): Record<string, GlobalVariableMeta> {
  const merged: Record<string, GlobalVariableMeta> = { ...local };
  const allKeys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);

  for (const key of allKeys) {
    const b = base[key] ?? {};
    const l = local[key] ?? {};
    const r = remote[key] ?? {};
    const bStr = JSON.stringify(b);
    const lStr = JSON.stringify(l);
    const rStr = JSON.stringify(r);
    const lChanged = lStr !== bStr;
    const rChanged = rStr !== bStr;

    if (!lChanged && !rChanged) {
      if (Object.keys(l).length > 0) merged[key] = l;
      else delete merged[key];
      continue;
    }
    if (lChanged && !rChanged) {
      if (Object.keys(l).length > 0) merged[key] = l;
      else delete merged[key];
      onAuto();
      continue;
    }
    if (!lChanged && rChanged) {
      if (Object.keys(r).length > 0) merged[key] = r;
      else delete merged[key];
      onAuto();
      continue;
    }

    if (lStr === rStr) {
      if (Object.keys(l).length > 0) merged[key] = l;
      else delete merged[key];
      onAuto();
      continue;
    }

    if (Object.keys(l).length > 0) merged[key] = l;
    else delete merged[key];
    conflicts.push({
      id: `global-meta#${key}`,
      domain: 'globalVariables',
      kind: 'field-overlap',
      label: `${key} metadata`,
      base: bStr || null,
      local: lStr,
      remote: rStr,
    });
  }

  return merged;
}

// ─── Per-collection variables ─────────────────────────────────────────────────

function mergeCollectionVars(
  base: Record<string, Record<string, string>>,
  local: Record<string, Record<string, string>>,
  remote: Record<string, Record<string, string>>,
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = { ...local };
  const allIds = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);

  for (const id of allIds) {
    result[id] = mergeFlatRecord(
      id,
      'collectionVariables',
      base[id] ?? {},
      local[id] ?? {},
      remote[id] ?? {},
      conflicts,
      onAuto,
    );
    if (!Object.hasOwn(remote, id) && Object.keys(result[id]).length === 0) delete result[id];
  }
  return result;
}

// ─── Mock routes ──────────────────────────────────────────────────────────────

function mergeMockRoutes(
  base: MockRoute[],
  local: MockRoute[],
  remote: MockRoute[],
  localDiff: ReturnType<typeof diffWorkspace>,
  remoteDiff: ReturnType<typeof diffWorkspace>,
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): MockRoute[] {
  const baseMap = new Map(base.map(r => [r.id, r]));
  const localMap = new Map(local.map(r => [r.id, r]));
  const remoteMap = new Map(remote.map(r => [r.id, r]));
  const lChanges = indexById(localDiff.mockRoutes);
  const rChanges = indexById(remoteDiff.mockRoutes);

  const result: MockRoute[] = [];
  const allIds = new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()]);

  for (const id of allIds) {
    const b = baseMap.get(id);
    const l = localMap.get(id);
    const r = remoteMap.get(id);

    if (!l && !r) continue;
    if (!l && !b && r) { result.push(r); onAuto(); continue; }
    if (l && !b && !r) { result.push(l); onAuto(); continue; }
    if (!l && b && r) {
      if (rChanges.get(id)?.kind === 'modified') {
        result.push(r);
        conflicts.push(makeConflict(id, 'mockRoute', 'delete-vs-edit', `${r.method} ${r.path}`, b, null, r));
      } else { onAuto(); }
      continue;
    }
    if (!r && b && l) {
      if (lChanges.get(id)?.kind === 'modified') {
        result.push(l);
        conflicts.push(makeConflict(id, 'mockRoute', 'delete-vs-edit', `${l.method} ${l.path}`, b, l, null));
      } else { onAuto(); }
      continue;
    }
    if (!l || !r) continue;

    if (deepEqual(l, r)) { result.push(l); onAuto(); continue; }
    if (deepEqual(b ?? {}, l)) { result.push(r); onAuto(); continue; }
    if (deepEqual(b ?? {}, r)) { result.push(l); onAuto(); continue; }

    result.push(l); // default local
    conflicts.push(makeConflict(id, 'mockRoute', 'field-overlap', `${l.method} ${l.path}`, b, l, r));
  }

  return arrange(result, base, local, remote, (r) => r.id);
}

// ─── Shared helpers ───────────────────────────────────────────────────────────

function makeConflict<T>(
  id: string,
  domain: ConflictDomain,
  kind: ConflictKind,
  label: string,
  base: T | null | undefined,
  local: T | null | undefined,
  remote: T | null | undefined,
  path?: string[],
): MergeConflictNode {
  return {
    id,
    domain,
    kind,
    label,
    path,
    base: base != null ? JSON.stringify(base, null, 2) : null,
    local: local != null ? JSON.stringify(local, null, 2) : '',
    remote: remote != null ? JSON.stringify(remote, null, 2) : '',
  };
}

function indexById<T>(changes: EntityChange<T>[]): Map<string, EntityChange<T>> {
  return new Map(changes.map(c => [c.id, c]));
}

function scriptExec(events: import('../../types').CollectionEvent[] | undefined, listen: 'prerequest' | 'test'): string {
  const ev = events?.find(e => e.listen === listen);
  if (!ev) return '';
  const exec = ev.script.exec;
  return Array.isArray(exec) ? exec.join('\n') : (exec ?? '');
}

function setScript(
  events: import('../../types').CollectionEvent[] | undefined,
  listen: 'prerequest' | 'test',
  exec: string,
): import('../../types').CollectionEvent[] {
  const existing: import('../../types').CollectionEvent[] = events ? [...events] : [];
  const idx = existing.findIndex(e => e.listen === listen);
  const ev: import('../../types').CollectionEvent = {
    listen,
    script: { type: 'text/javascript', exec: exec.split('\n') },
  };
  if (idx >= 0) {
    existing[idx] = ev;
  } else {
    existing.push(ev);
  }
  return existing;
}

// Re-export EntityChange for consumers
export type { EntityChange };
