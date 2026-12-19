// The OpenAPI specification a collection was last checked against, kept on this device only (never in a collection,
// an export, a snapshot or the sync): it can name internal hosts. One slot per collection: the current specification
// and the one it replaced, so "what changed" can be answered without loading the old file again.

export interface RememberedSpec { name: string; text: string; savedAt: number }

/**
 * Where a collection's specification came from and how it was imported, so it can be fetched again and turned into
 * the same kind of requests. Device-only like the text itself: the URL may hold a token and the host rewrites name
 * internal hosts.
 */
export interface SpecSource {
  url?: string;
  hostReplacements?: { from: string; to: string }[];
  /** Operation ids chosen in the import dialog; absent when everything was imported. */
  selectedRequestIds?: string[];
  /** Look for a newer version when the app starts. */
  checkOnStart?: boolean;
  /** The collection was built from this specification by the import (so the first version kept is its base). */
  fromImport?: boolean;
}

export interface SpecSlot {
  current: RememberedSpec;
  /**
   * The version the collection's requests were built from. Loading another file in the OpenAPI window replaces
   * `current` (to look at coverage or changes) but must not move this: updates are measured from here. Absent
   * while `current` is still that version.
   */
  base?: RememberedSpec;
  previous?: RememberedSpec;
  source?: SpecSource;
  /** A newer version fetched from `source.url` and not applied yet. */
  pending?: RememberedSpec;
}

/** localStorage holds a few MB for the whole app: a specification above this is used but not kept. */
export const MAX_REMEMBERED_CHARS = 1_500_000;
const MAX_SLOTS = 50;
const MAX_URL_CHARS = 2000;
const MAX_RULES = 50;
const MAX_SELECTED = 5000;

export type RememberOutcome = 'saved' | 'unchanged' | 'too-large' | 'unavailable';

const key = (workspaceId: string) => `apilix_collection_specs_${workspaceId || 'default'}`;

function readSpec(v: unknown): RememberedSpec | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.text !== 'string' || !o.text || o.text.length > MAX_REMEMBERED_CHARS) return undefined;
  return { name: typeof o.name === 'string' ? o.name.slice(0, 200) : '', text: o.text, savedAt: typeof o.savedAt === 'number' ? o.savedAt : 0 };
}

function readSource(v: unknown): SpecSource | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const out: SpecSource = {};
  if (typeof o.url === 'string' && o.url.length <= MAX_URL_CHARS && /^https?:\/\//i.test(o.url)) out.url = o.url;
  if (Array.isArray(o.hostReplacements)) {
    const rules = o.hostReplacements
      .filter((r): r is { from: string; to: string } => !!r && typeof r === 'object' && typeof (r as { from?: unknown }).from === 'string' && typeof (r as { to?: unknown }).to === 'string')
      .slice(0, MAX_RULES)
      .map(r => ({ from: r.from.slice(0, MAX_URL_CHARS), to: r.to.slice(0, MAX_URL_CHARS) }));
    if (rules.length) out.hostReplacements = rules;
  }
  if (Array.isArray(o.selectedRequestIds)) {
    out.selectedRequestIds = o.selectedRequestIds.filter((x): x is string => typeof x === 'string' && x.length <= 500).slice(0, MAX_SELECTED);
  }
  if (o.checkOnStart === true) out.checkOnStart = true;
  if (o.fromImport === true) out.fromImport = true;
  return Object.keys(out).length ? out : undefined;
}

/** What is in storage may be old, edited or damaged: keep only well-formed slots. */
export function readSpecSlots(raw: unknown): Record<string, SpecSlot> {
  const out: Record<string, SpecSlot> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, slot] of Object.entries(raw as Record<string, unknown>).slice(0, MAX_SLOTS)) {
    if (!slot || typeof slot !== 'object') continue;
    const current = readSpec((slot as Record<string, unknown>).current);
    if (!current) continue;
    const previous = readSpec((slot as Record<string, unknown>).previous);
    const source = readSource((slot as Record<string, unknown>).source);
    const pending = readSpec((slot as Record<string, unknown>).pending);
    const base = readSpec((slot as Record<string, unknown>).base);
    out[id] = { current, ...(base && { base }), ...(previous && { previous }), ...(source && { source }), ...(pending && { pending }) };
  }
  return out;
}

// The store can hold several MB and every collection row asks for its slot: parse again only when the stored text changed.
const cache = new Map<string, { raw: string | null; slots: Record<string, SpecSlot> }>();

function load(workspaceId: string): Record<string, SpecSlot> {
  let raw: string | null;
  try { raw = localStorage.getItem(key(workspaceId)); } catch { return {}; }
  const hit = cache.get(workspaceId);
  if (hit && hit.raw === raw) return copyMap(hit.slots);
  let slots: Record<string, SpecSlot> = {};
  try { slots = readSpecSlots(JSON.parse(raw ?? 'null')); } catch { slots = {}; }
  cache.set(workspaceId, { raw, slots });
  return copyMap(slots);
}

/** Callers add and remove entries before saving: hand out a copy of the map (the slots in it are replaced, never edited). */
function copyMap(slots: Record<string, SpecSlot>): Record<string, SpecSlot> {
  return { ...slots };
}

const listeners = new Set<() => void>();

/** Called after any change made through this module, so a badge elsewhere on the page can refresh. */
export function onSpecSlotsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function save(workspaceId: string, slots: Record<string, SpecSlot>): boolean {
  try {
    if (Object.keys(slots).length === 0) localStorage.removeItem(key(workspaceId));
    else localStorage.setItem(key(workspaceId), JSON.stringify(slots));
  } catch { return false; } // quota or storage disabled
  listeners.forEach(l => l());
  return true;
}

export function getSpecSlots(workspaceId: string): Record<string, SpecSlot> {
  return load(workspaceId);
}

export function getSpecSlot(workspaceId: string, collectionId: string): SpecSlot | undefined {
  return load(workspaceId)[collectionId];
}

/** Keeps `text` as the current specification; the one it replaces becomes the previous one. */
export function rememberSpec(workspaceId: string, collectionId: string, spec: { name: string; text: string }, now = Date.now()): RememberOutcome {
  if (spec.text.length > MAX_REMEMBERED_CHARS) return 'too-large';
  const slots = load(workspaceId);
  const existing = slots[collectionId];
  if (existing && existing.current.text === spec.text) {
    if (spec.name && existing.current.name !== spec.name) {
      slots[collectionId] = { ...existing, current: { ...existing.current, name: spec.name } };
      return save(workspaceId, slots) ? 'saved' : 'unavailable';
    }
    return 'unchanged';
  }
  // The source stays; a pending version is done with once it has become the current one.
  slots[collectionId] = {
    current: { name: spec.name.slice(0, 200), text: spec.text, savedAt: now },
    ...(existing ? { previous: existing.current } : {}),
    // The first version kept for an imported collection stays its base while other files are looked at.
    ...(existing?.base ? { base: existing.base } : existing?.source?.fromImport ? { base: existing.current } : {}),
    ...(existing?.source ? { source: existing.source } : {}),
    ...(existing?.pending && existing.pending.text !== spec.text ? { pending: existing.pending } : {}),
  };
  return save(workspaceId, slots) ? 'saved' : 'unavailable';
}

/** The version a collection's requests were built from (the one updates are measured from). */
export function baseOf(slot: SpecSlot): RememberedSpec {
  return slot.base ?? slot.current;
}

/** Sets how the collection's specification was obtained. Needs a remembered specification to attach to. */
export function setSpecSource(workspaceId: string, collectionId: string, source: SpecSource | undefined): boolean {
  const slots = load(workspaceId);
  const existing = slots[collectionId];
  if (!existing) return false;
  const { source: _old, ...rest } = existing;
  void _old;
  slots[collectionId] = source && Object.keys(source).length ? { ...rest, source } : rest;
  return save(workspaceId, slots);
}

/**
 * The pending version has been dealt with (applied, or set aside): it becomes the specification the collection is
 * measured from, and the one it replaces is kept as the previous version to compare with.
 */
export function markSpecSynced(workspaceId: string, collectionId: string): boolean {
  const slots = load(workspaceId);
  const existing = slots[collectionId];
  if (!existing?.pending) return false;
  const { base: _b, pending: _p, ...rest } = existing;
  void _b; void _p;
  slots[collectionId] = { ...rest, current: existing.pending, previous: existing.base ?? existing.current };
  return save(workspaceId, slots);
}

/** Keeps (or, with undefined, drops) a newer version found at the source and not applied yet. */
export function setPendingSpec(workspaceId: string, collectionId: string, pending: { name: string; text: string } | undefined, now = Date.now()): boolean {
  const slots = load(workspaceId);
  const existing = slots[collectionId];
  if (!existing) return false;
  if (pending && pending.text.length > MAX_REMEMBERED_CHARS) return false;
  const { pending: _old, ...rest } = existing;
  void _old;
  slots[collectionId] = pending ? { ...rest, pending: { name: pending.name.slice(0, 200), text: pending.text, savedAt: now } } : rest;
  return save(workspaceId, slots);
}

/** `all` forgets the collection's specifications; `previous` only the one that was replaced. */
export function forgetSpec(workspaceId: string, collectionId: string, which: 'all' | 'previous' = 'all'): void {
  const slots = load(workspaceId);
  const existing = slots[collectionId];
  if (!existing) return;
  if (which === 'previous') { const { previous: _p, ...rest } = existing; void _p; slots[collectionId] = rest; }
  else delete slots[collectionId];
  save(workspaceId, slots);
}

/** Drops the slots of collections that no longer exist. */
export function pruneSpecs(workspaceId: string, collectionIds: string[]): void {
  const slots = load(workspaceId);
  const keep = new Set(collectionIds);
  let changed = false;
  for (const id of Object.keys(slots)) if (!keep.has(id)) { delete slots[id]; changed = true; }
  if (changed) save(workspaceId, slots);
}
