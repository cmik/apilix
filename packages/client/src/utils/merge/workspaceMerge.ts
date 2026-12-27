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
  AppCollection,
  AppEnvironment,
  CollectionItem,
  MockRoute,
  GlobalVariableMeta,
  MergeResult,
  MergeConflictNode,
  ConflictDomain,
  ConflictKind,
} from '../../types';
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
    collections: mergeCollections(base, local, remote, localDiff, remoteDiff, conflicts, () => autoMergedCount++),
    environments: mergeEnvironments(base.environments, local.environments, remote.environments, localDiff, remoteDiff, conflicts, () => autoMergedCount++),
    globalVariables: mergedGlobals.values,
    ...(Object.keys(mergedGlobals.meta).length > 0 ? { globalVariableMeta: mergedGlobals.meta } : {}),
    collectionVariables: mergeCollectionVars(base.collectionVariables, local.collectionVariables, remote.collectionVariables, conflicts, () => autoMergedCount++),
    mockRoutes: mergeMockRoutes(base.mockRoutes, local.mockRoutes, remote.mockRoutes, localDiff, remoteDiff, conflicts, () => autoMergedCount++),
    mockCollections: local.mockCollections, // last-write-wins (rarely edited by teams)
    mockPort: local.mockPort !== base.mockPort ? local.mockPort : remote.mockPort,
    ...(base.responseSchemas || local.responseSchemas || remote.responseSchemas
      ? { responseSchemas: mergeResponseSchemas(base.responseSchemas ?? [], local.responseSchemas ?? [], remote.responseSchemas ?? base.responseSchemas ?? [], conflicts, () => autoMergedCount++) }
      : {}),
    // Connections are not merged field by field: this device's list stays (a base saved before the fix has none).
    ...(local.databases ? { databases: local.databases } : {}),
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
  const baseMap = new Map(base.map(s => [s.id, s]));
  const localMap = new Map(local.map(s => [s.id, s]));
  const remoteMap = new Map(remote.map(s => [s.id, s]));
  const ids = [...new Set([...local.map(s => s.id), ...remote.map(s => s.id), ...base.map(s => s.id)])];
  const out: ResponseSchema[] = [];
  for (const id of ids) {
    const b = baseMap.get(id); const l = localMap.get(id); const r = remoteMap.get(id);
    const lChanged = key(l) !== key(b);
    const rChanged = key(r) !== key(b);
    let pick: ResponseSchema | undefined;
    if (!lChanged && !rChanged) pick = l;
    else if (lChanged && !rChanged) { pick = l; onAuto(); }
    else if (!lChanged && rChanged) { pick = r; onAuto(); }
    else if (key(l) === key(r)) pick = l;
    else {
      // Both sides changed it differently (edit/edit, add/add with the same id, or delete-vs-edit).
      pick = l;
      const kind: ConflictKind = !l || !r ? 'delete-vs-edit' : 'field-overlap';
      conflicts.push(makeConflict(id, 'responseSchema', kind, (l ?? r)!.name, b, l, r));
    }
    if (pick) out.push(pick);
  }
  return dedupeSchemaNames(out);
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
): AppCollection[] {
  const baseMap = new Map(base.collections.map(c => [c._id, c]));
  const localMap = new Map(local.collections.map(c => [c._id, c]));
  const remoteMap = new Map(remote.collections.map(c => [c._id, c]));

  const localColChanges = indexById(localDiff.collections);
  const remoteColChanges = indexById(remoteDiff.collections);
  const localReqChanges = indexById(localDiff.requests);
  const remoteReqChanges = indexById(remoteDiff.requests);

  const allIds = new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()]);
  const result: AppCollection[] = [];

  for (const id of allIds) {
    const b = baseMap.get(id);
    const l = localMap.get(id);
    const r = remoteMap.get(id);

    const localChange = localColChanges.get(id);
    const remoteChange = remoteColChanges.get(id);

    // Both deleted
    if (!l && !r) continue;
    // Only remote has it (added)
    if (!l && !b && r) { result.push(r); onAuto(); continue; }
    // Only local has it (added)
    if (l && !b && !r) { result.push(l); onAuto(); continue; }
    // Remote deleted, local kept
    if (l && b && !r) {
      if (localChange?.kind === 'modified') {
        // delete-vs-edit: keep local, record conflict
        result.push(l);
        conflicts.push(makeConflict(id, 'collection', 'delete-vs-edit', l.info.name, b, l, null));
      } else {
        onAuto(); // remote deletion wins
      }
      continue;
    }
    // Local deleted, remote kept
    if (!l && b && r) {
      if (remoteChange?.kind === 'modified') {
        result.push(r);
        conflicts.push(makeConflict(id, 'collection', 'delete-vs-edit', r.info.name, b, null, r));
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
      localReqChanges,
      remoteReqChanges,
      conflicts,
      onAuto,
    );
    result.push(merged);
  }

  return result;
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

// ─── Items (recursive) ───────────────────────────────────────────────────────

function mergeItems(
  base: CollectionItem[],
  local: CollectionItem[],
  remote: CollectionItem[],
  path: string[],
  localReqChanges: Map<string, EntityChange<CollectionItem>>,
  remoteReqChanges: Map<string, EntityChange<CollectionItem>>,
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): CollectionItem[] {
  const baseMap = new Map(base.map(i => [i.id ?? i.name, i]));
  const localMap = new Map(local.map(i => [i.id ?? i.name, i]));
  const remoteMap = new Map(remote.map(i => [i.id ?? i.name, i]));

  // Preserve local ordering; append remote-only additions at the end
  const ordered: CollectionItem[] = [];
  const seen = new Set<string>();

  const processItem = (key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);

    const b = baseMap.get(key);
    const l = localMap.get(key);
    const r = remoteMap.get(key);

    if (!l && !r) return; // both deleted
    if (l && !b && !r) { ordered.push(l); onAuto(); return; } // local added
    if (r && !b && !l) { ordered.push(r); onAuto(); return; } // remote added

    const lc = localReqChanges.get(key);
    const rc = remoteReqChanges.get(key);

    // delete-vs-edit
    if (!l && b && r && rc?.kind === 'modified') {
      ordered.push(r);
      conflicts.push(makeConflict(key, 'request', 'delete-vs-edit', r.name, b, null, r, path));
      return;
    }
    if (!r && b && l && lc?.kind === 'modified') {
      ordered.push(l);
      conflicts.push(makeConflict(key, 'request', 'delete-vs-edit', l.name, b, l, null, path));
      return;
    }
    if (!l || !r) { onAuto(); return; } // clean deletion by one side

    // Both present — merge request/folder
    const isFolder = Boolean(l.item);
    if (isFolder) {
      const at: Place = { id: key, domain: 'request', label: l.name, path, conflicts, onAuto };
      const mergedFolder = mergeFields(b, l, r, ['id', 'item', 'event', 'request'], '', at);
      mergeScripts(b?.event, l.event, r.event, mergedFolder, at);
      mergedFolder.item = mergeItems(b?.item ?? [], l.item ?? [], r.item ?? [], [...path, l.name], localReqChanges, remoteReqChanges, conflicts, onAuto);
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

  return ordered;
}

function mergeRequestItem(
  b: CollectionItem | null,
  l: CollectionItem,
  r: CollectionItem,
  path: string[],
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): CollectionItem {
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
    if (same(key, lv, rv) || same(key, rv, bv)) {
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
    at.conflicts.push({ id: `${at.id}#${listen}`, domain: at.domain, kind: 'field-overlap', label: `${at.label} — ${listen} script`, path: at.path, base: bScript || null, local: lScript, remote: rScript });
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
  const known = field !== null || part === 'body' || part === 'prerequest' || part === 'test';
  const id = known ? conflict.id.slice(0, cut) : conflict.id;
  const found = findNode(data, conflict.domain, id);
  if (!found) return;
  const { list, index } = found;
  const node = list[index] as AppCollection & CollectionItem;
  if (!known) {
    // the whole collection or request: deleted on one side, edited on the other
    if (value.trim() === '') { if (explicit) list.splice(index, 1); return; }
    const parsed = parseJson(value);
    if (isPlain(parsed)) list[index] = parsed as unknown as typeof node;
  } else if (part === 'body') {
    if (node.request) node.request.body = { ...(node.request.body ?? { mode: 'raw' }), raw: value };
  } else if (field === null) {
    node.event = setScript(node.event, part as 'prerequest' | 'test', value);
  } else {
    const keys = field.split('.');
    const last = keys.pop()!;
    let target = node as unknown as Loose;
    for (const key of keys) {
      if (!Object.hasOwn(target, key) || !isPlain(target[key])) return;
      target = target[key] as Loose;
    }
    if (value === '') delete target[last];
    else {
      const next = TEXT_FIELD.test(field) ? value : parseJson(value);
      if (next !== undefined) target[last] = next;
    }
  }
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
  localDiff: ReturnType<typeof diffWorkspace>,
  remoteDiff: ReturnType<typeof diffWorkspace>,
  conflicts: MergeConflictNode[],
  onAuto: () => void,
): AppEnvironment[] {
  const baseMap = new Map(base.map(e => [e._id, e]));
  const localMap = new Map(local.map(e => [e._id, e]));
  const remoteMap = new Map(remote.map(e => [e._id, e]));

  const lChanges = indexById(localDiff.environments);
  const rChanges = indexById(remoteDiff.environments);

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
      if (rChanges.get(id)?.kind === 'modified') {
        result.push(r);
        conflicts.push(makeConflict(id, 'environment', 'delete-vs-edit', r.name, b, null, r));
      } else { onAuto(); }
      continue;
    }
    if (!r && b && l) {
      if (lChanges.get(id)?.kind === 'modified') {
        result.push(l);
        conflicts.push(makeConflict(id, 'environment', 'delete-vs-edit', l.name, b, l, null));
      } else { onAuto(); }
      continue;
    }

    if (!l || !r) continue;

    const mergedEnv: AppEnvironment = { ...l };

    // Name
    const bName = b?.name ?? l.name;
    if (l.name !== bName && r.name !== bName && l.name !== r.name) {
      conflicts.push(makeConflict(id, 'environment', 'rename-vs-rename', l.name, bName, l.name, r.name));
    } else if (l.name === bName && r.name !== bName) {
      mergedEnv.name = r.name;
      onAuto();
    }

    // Values: merge by key name
    // Use full row objects so metadata (enabled, secret, type) is preserved.
    const bRows = Object.fromEntries((b?.values ?? []).map(v => [v.key, v]));
    const lRows = Object.fromEntries(l.values.map(v => [v.key, v]));
    const rRows = Object.fromEntries(r.values.map(v => [v.key, v]));

    const bVals = Object.fromEntries((b?.values ?? []).map(v => [v.key, v.value]));
    const lVals = Object.fromEntries(l.values.map(v => [v.key, v.value]));
    const rVals = Object.fromEntries(r.values.map(v => [v.key, v.value]));

    const allKeys = new Set([...Object.keys(bVals), ...Object.keys(lVals), ...Object.keys(rVals)]);
    const mergedValues: AppEnvironment['values'] = [];

    for (const key of allKeys) {
      const bv = bVals[key];
      const lv = lVals[key];
      const rv = rVals[key];

      const lChanged = lv !== bv;
      const rChanged = rv !== bv;

      // Base row used to carry non-value metadata (enabled, secret, type) when
      // neither side modified the row, or as a fallback for new rows.
      const lRow = lRows[key];
      const rRow = rRows[key];
      const bRow = bRows[key];

      if (!lChanged && !rChanged) {
        // the flags (enabled, type...) can change alone; a value secret on one side stays secret
        if (lRow && rRow) {
          const row = deepEqual(lRow, bRow) ? rRow : lRow;
          mergedValues.push(lRow.secret || rRow.secret ? { ...row, secret: true } : row);
        } else if (lRow) mergedValues.push(lRow);
      } else if (lChanged && !rChanged) {
        if (lv !== undefined) mergedValues.push({ ...(bRow ?? lRow!), ...lRow!, value: lv });
        else { /* deleted by local */ }
        onAuto();
      } else if (!lChanged && rChanged) {
        if (rv !== undefined) mergedValues.push({ ...(bRow ?? lRow ?? rRow!), ...rRow!, value: rv });
        else { /* deleted by remote */ }
        onAuto();
      } else {
        // Both changed
        if (lv === rv) {
          // Values converged — prefer local metadata
          if (lv !== undefined) mergedValues.push({ ...(bRow ?? lRow!), ...lRow!, value: lv });
          onAuto();
        } else {
          // Conflict — default to local value and metadata
          mergedValues.push({ ...(bRow ?? lRow!), ...lRow!, value: lv ?? '' });
          conflicts.push({
            id: `${id}#${key}`,
            domain: 'environment',
            kind: 'field-overlap',
            label: `${mergedEnv.name} — ${key}`,
            base: bv ?? null,
            local: lv ?? '',
            remote: rv ?? '',
          });
        }
      }
    }

    mergedEnv.values = mergedValues;
    result.push(mergedEnv);
  }

  return result;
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
    if (mergedMeta[key] && Object.keys(mergedMeta[key]).length > 0) {
      prunedMeta[key] = mergedMeta[key];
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
    const b = base[key];
    const l = local[key];
    const r = remote[key];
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
        if (l !== undefined) merged[key] = l; else delete merged[key];
        conflicts.push({
          id: `${id}#${key}`,
          domain,
          kind: 'field-overlap',
          label: `${key}`,
          base: b ?? null,
          local: l ?? '',
          remote: r ?? '',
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

  return result;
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
