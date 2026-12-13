// The OpenAPI specification a collection was last checked against, kept on this device only (never in a collection,
// an export, a snapshot or the sync): it can name internal hosts. One slot per collection: the current specification
// and the one it replaced, so "what changed" can be answered without loading the old file again.

export interface RememberedSpec { name: string; text: string; savedAt: number }
export interface SpecSlot { current: RememberedSpec; previous?: RememberedSpec }

/** localStorage holds a few MB for the whole app: a specification above this is used but not kept. */
export const MAX_REMEMBERED_CHARS = 1_500_000;
const MAX_SLOTS = 50;

export type RememberOutcome = 'saved' | 'unchanged' | 'too-large' | 'unavailable';

const key = (workspaceId: string) => `apilix_collection_specs_${workspaceId || 'default'}`;

function readSpec(v: unknown): RememberedSpec | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.text !== 'string' || !o.text || o.text.length > MAX_REMEMBERED_CHARS) return undefined;
  return { name: typeof o.name === 'string' ? o.name.slice(0, 200) : '', text: o.text, savedAt: typeof o.savedAt === 'number' ? o.savedAt : 0 };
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
    out[id] = previous ? { current, previous } : { current };
  }
  return out;
}

function load(workspaceId: string): Record<string, SpecSlot> {
  try { return readSpecSlots(JSON.parse(localStorage.getItem(key(workspaceId)) ?? 'null')); } catch { return {}; }
}

function save(workspaceId: string, slots: Record<string, SpecSlot>): boolean {
  try {
    if (Object.keys(slots).length === 0) localStorage.removeItem(key(workspaceId));
    else localStorage.setItem(key(workspaceId), JSON.stringify(slots));
    return true;
  } catch { return false; } // quota or storage disabled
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
  slots[collectionId] = {
    current: { name: spec.name.slice(0, 200), text: spec.text, savedAt: now },
    ...(existing ? { previous: existing.current } : {}),
  };
  return save(workspaceId, slots) ? 'saved' : 'unavailable';
}

/** `all` forgets the collection's specifications; `previous` only the one that was replaced. */
export function forgetSpec(workspaceId: string, collectionId: string, which: 'all' | 'previous' = 'all'): void {
  const slots = load(workspaceId);
  const existing = slots[collectionId];
  if (!existing) return;
  if (which === 'previous') slots[collectionId] = { current: existing.current };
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
