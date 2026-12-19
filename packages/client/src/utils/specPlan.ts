import type { AppCollection, CollectionBody, CollectionHeader, CollectionItem } from '../types';
import { parseOpenApiSpecWithPreview } from './openApiUtils';
import { analyzeCollectionCoverage } from './openApiCoverage';
import { applyImportRewrites } from './specSync';
import type { SpecSource } from './specMemory';

/**
 * Brings a collection up to date with a newer version of the specification it was built from, without losing what the
 * user did to it. Three versions are compared per request, field by field:
 *  - the BASE: what the import produced from the old specification;
 *  - the NEWER: what the import would produce from the new one;
 *  - the REQUEST as it is now in the collection.
 * A field the newer version did not change is left alone. A field it changed and the user did not touch is updated.
 * A field both changed is a conflict: the user's value stays unless they pick the specification's.
 * Scripts, tests, assertions, schemas and everything else the specification does not describe are never read or written.
 */

export type ChangeKind = 'auto' | 'conflict';

export interface FieldChange {
  /** Stable within a plan: `<request id>::<field>`. */
  id: string;
  kind: ChangeKind;
  /** "Query parameter limit", "Body"... */
  label: string;
  /** What the request has now (conflicts only), shortened for display. */
  mine?: string;
  /** What the newer specification says, shortened for display. */
  theirs: string;
  /** Applies the specification's side of this change to a copy of the request. */
  apply: (item: CollectionItem) => CollectionItem;
}

export interface RequestPlan {
  requestId: string;
  name: string;
  operation: string;
  changes: FieldChange[];
}

export interface RemovedRequest {
  requestId: string;
  name: string;
  operation: string;
}

export interface UpdatePlan {
  requests: RequestPlan[];
  /** Requests whose operation the newer version no longer has. */
  removed: RemovedRequest[];
}

const SHORT = 90;
const short = (v: string) => (v.length > SHORT ? `${v.slice(0, SHORT)}…` : v);

// ── Addresses ───────────────────────────────────────────────────────────────

const rawOf = (item: CollectionItem): string => {
  const u = item.request?.url;
  return typeof u === 'string' ? u : u?.raw ?? '';
};

interface Param { key: string; value: string; text: string }
interface SplitUrl { head: string; params: Param[] }

/** Splits an address at its first `?` that is not inside a `{{variable}}`. */
export function splitUrl(raw: string): SplitUrl {
  let at = -1;
  for (let i = 0; i < raw.length; i++) {
    if (raw.startsWith('{{', i)) {
      const end = raw.indexOf('}}', i + 2);
      if (end < 0) break;
      i = end + 1;
    } else if (raw[i] === '?') { at = i; break; }
  }
  if (at < 0) return { head: raw, params: [] };
  const params = raw.slice(at + 1).split('&').filter(Boolean).map(text => {
    const eq = text.indexOf('=');
    return { key: eq < 0 ? text : text.slice(0, eq), value: eq < 0 ? '' : text.slice(eq + 1), text };
  });
  return { head: raw.slice(0, at), params };
}

const joinUrl = (head: string, params: Param[]) => (params.length ? `${head}?${params.map(p => p.text).join('&')}` : head);
const paramMap = (ps: Param[]) => { const m = new Map<string, Param>(); for (const p of ps) if (!m.has(p.key)) m.set(p.key, p); return m; };

const decode = (v: string) => { try { return decodeURIComponent(v.replace(/\+/g, ' ')); } catch { return v; } };

/** The parameters the user switched off: they are in `url.query` only, never in `raw`. */
const disabledParams = (item: CollectionItem) => {
  const u = item.request?.url;
  return typeof u === 'string' || !u?.query ? [] : u.query.filter(q => q.disabled);
};

/** Replaces the address of a request, keeping the `query` array (when there is one) in step and the parameters switched off. */
function withRaw(item: CollectionItem, raw: string): CollectionItem {
  const req = item.request;
  if (!req) return item;
  const url = req.url;
  if (typeof url === 'string') return { ...item, request: { ...req, url: raw } };
  const next = { ...url, raw };
  if (url.query) {
    const params = splitUrl(raw).params;
    const old = new Map(url.query.filter(q => !q.disabled).map(q => [q.key, q]));
    const enabled = params.map(p => ({ ...(old.get(p.key) ?? {}), key: p.key, value: decode(p.value) }));
    next.query = [...enabled, ...url.query.filter(q => q.disabled)];
  }
  return { ...item, request: { ...req, url: next } };
}

function urlChanges(id: string, b: CollectionItem, n: CollectionItem, r: CollectionItem): FieldChange[] {
  const out: FieldChange[] = [];
  const base = splitUrl(rawOf(b)), newer = splitUrl(rawOf(n)), mine = splitUrl(rawOf(r));

  if (base.head !== newer.head && mine.head !== newer.head) {
    const untouched = mine.head === base.head;
    out.push({
      id: `${id}::path`, kind: untouched ? 'auto' : 'conflict', label: 'Address',
      ...(untouched ? {} : { mine: short(mine.head) }), theirs: short(newer.head),
      apply: it => { const cur = splitUrl(rawOf(it)); return withRaw(it, joinUrl(newer.head, cur.params)); },
    });
  }

  const bm = paramMap(base.params), nm = paramMap(newer.params), rm = paramMap(mine.params);
  const off = new Set(disabledParams(r).map(q => q.key)); // switched off by the user: their choice, left alone
  for (const [key, np] of nm) {
    if (off.has(key)) continue;
    const bp = bm.get(key), rp = rm.get(key);
    if (!bp) {
      if (rp) continue; // the user already has it
      out.push({ id: `${id}::q:${key}`, kind: 'auto', label: `Query parameter ${key} (new)`, theirs: short(np.text),
        apply: it => { const cur = splitUrl(rawOf(it)); return cur.params.some(p => p.key === key) || disabledParams(it).some(q => q.key === key) ? it : withRaw(it, joinUrl(cur.head, [...cur.params, np])); } });
    } else if (bp.value !== np.value && rp?.value !== np.value) {
      const untouched = rp?.value === bp.value;
      if (!rp) continue; // the user removed it: their choice
      out.push({ id: `${id}::q:${key}`, kind: untouched ? 'auto' : 'conflict', label: `Query parameter ${key}`,
        ...(untouched ? {} : { mine: short(rp.text) }), theirs: short(np.text),
        apply: it => { const cur = splitUrl(rawOf(it)); return withRaw(it, joinUrl(cur.head, cur.params.map(p => (p.key === key ? np : p)))); } });
    }
  }
  for (const [key, bp] of bm) {
    if (nm.has(key)) continue;
    const rp = rm.get(key);
    if (!rp) continue;
    const untouched = rp.value === bp.value;
    out.push({ id: `${id}::q:${key}`, kind: untouched ? 'auto' : 'conflict', label: `Query parameter ${key} (removed)`,
      ...(untouched ? {} : { mine: short(rp.text) }), theirs: '(removed)',
      apply: it => { const cur = splitUrl(rawOf(it)); return withRaw(it, joinUrl(cur.head, cur.params.filter(p => p.key !== key))); } });
  }
  return out;
}

// ── Headers ─────────────────────────────────────────────────────────────────

function headerChanges(id: string, b: CollectionItem, n: CollectionItem, r: CollectionItem): FieldChange[] {
  const out: FieldChange[] = [];
  const index = (it: CollectionItem) => new Map((it.request?.header ?? []).map(h => [h.key.toLowerCase(), h]));
  const bm = index(b), nm = index(n), rm = index(r);
  const setHeaders = (it: CollectionItem, fn: (hs: CollectionHeader[]) => CollectionHeader[]): CollectionItem =>
    it.request ? { ...it, request: { ...it.request, header: fn(it.request.header ?? []) } } : it;

  for (const [k, nh] of nm) {
    const bh = bm.get(k), rh = rm.get(k);
    if (!bh) {
      if (rh) continue;
      out.push({ id: `${id}::h:${k}`, kind: 'auto', label: `Header ${nh.key} (new)`, theirs: short(nh.value),
        apply: it => setHeaders(it, hs => (hs.some(h => h.key.toLowerCase() === k) ? hs : [...hs, { ...nh }])) });
    } else if (bh.value !== nh.value && rh && rh.value !== nh.value) {
      const untouched = rh.value === bh.value;
      out.push({ id: `${id}::h:${k}`, kind: untouched ? 'auto' : 'conflict', label: `Header ${nh.key}`,
        ...(untouched ? {} : { mine: short(rh.value) }), theirs: short(nh.value),
        apply: it => setHeaders(it, hs => { const at = hs.findIndex(h => h.key.toLowerCase() === k); return at < 0 ? hs : hs.map((h, i) => (i === at ? { ...h, value: nh.value } : h)); }) });
    }
  }
  for (const [k, bh] of bm) {
    if (nm.has(k)) continue;
    const rh = rm.get(k);
    if (!rh) continue;
    const untouched = rh.value === bh.value;
    out.push({ id: `${id}::h:${k}`, kind: untouched ? 'auto' : 'conflict', label: `Header ${bh.key} (removed)`,
      ...(untouched ? {} : { mine: short(rh.value) }), theirs: '(removed)',
      apply: it => setHeaders(it, hs => { const at = hs.findIndex(h => h.key.toLowerCase() === k); return at < 0 ? hs : hs.filter((_, i) => i !== at); }) });
  }
  return out;
}

// ── Body, name, description: one value each ─────────────────────────────────

const bodyKey = (body: CollectionBody | undefined): string => {
  if (!body || body.mode === 'none') return '';
  return JSON.stringify({ mode: body.mode, raw: body.raw, urlencoded: body.urlencoded, formdata: body.formdata, graphql: body.graphql });
};
const bodyText = (body: CollectionBody | undefined): string => {
  if (!body || body.mode === 'none') return '(none)';
  if (body.mode === 'raw') return short((body.raw ?? '').replace(/\s+/g, ' '));
  return short(bodyKey(body));
};

function singleValue<T>(id: string, field: string, label: string, b: T, n: T, r: T, key: (v: T) => string, show: (v: T) => string, set: (it: CollectionItem, v: T) => CollectionItem, nv: T): FieldChange | null {
  const kb = key(b), kn = key(n), kr = key(r);
  if (kb === kn || kr === kn) return null;
  const untouched = kr === kb;
  return { id: `${id}::${field}`, kind: untouched ? 'auto' : 'conflict', label, ...(untouched ? {} : { mine: show(r) }), theirs: show(n), apply: it => set(it, nv) };
}

function valueChanges(id: string, b: CollectionItem, n: CollectionItem, r: CollectionItem): FieldChange[] {
  const out: (FieldChange | null)[] = [];
  out.push(singleValue(id, 'body', 'Body', b.request?.body, n.request?.body, r.request?.body, bodyKey, bodyText,
    (it, v) => (it.request ? { ...it, request: { ...it.request, body: v ? JSON.parse(JSON.stringify(v)) : undefined } } : it), n.request?.body));
  out.push(singleValue(id, 'name', 'Name', b.name, n.name, r.name, v => v, v => short(v), (it, v) => ({ ...it, name: v }), n.name));
  const desc = (it: CollectionItem) => it.request?.description ?? it.description ?? '';
  out.push(singleValue(id, 'description', 'Description', desc(b), desc(n), desc(r), v => v, v => short(v.replace(/\s+/g, ' ')),
    (it, v) => ({ ...it, ...(it.description !== undefined && { description: v }), ...(it.request && { request: { ...it.request, description: v } }) }), desc(n)));
  return out.filter((c): c is FieldChange => !!c);
}

// ── The plan ────────────────────────────────────────────────────────────────

function flatRequests(items: CollectionItem[], out = new Map<string, CollectionItem>()): Map<string, CollectionItem> {
  for (const i of items) {
    if (i.item) flatRequests(i.item, out);
    else if (i.request && i.id) out.set(i.id, i);
  }
  return out;
}

/** The requests an import would build from `text`, by operation id (`oa:METHOD:/path`), with the import's address rewrites. */
const builtCache = new Map<string, Map<string, CollectionItem>>();

function builtFrom(text: string, source: Pick<SpecSource, 'hostReplacements'> | undefined): Map<string, CollectionItem> {
  // Parsing a large specification is the slow part and the same two texts are asked for again at every refresh.
  const cacheKey = `${JSON.stringify(source?.hostReplacements ?? [])}\n${text}`;
  const hit = builtCache.get(cacheKey);
  if (hit) return hit;
  const built = buildItems(text, source);
  builtCache.set(cacheKey, built);
  if (builtCache.size > 4) builtCache.delete(builtCache.keys().next().value as string);
  return built;
}

function buildItems(text: string, source: Pick<SpecSource, 'hostReplacements'> | undefined): Map<string, CollectionItem> {
  const parsed = parseOpenApiSpecWithPreview(text);
  const { items } = applyImportRewrites(parsed.items, source);
  const out = new Map<string, CollectionItem>();
  const walk = (nodes: CollectionItem[]) => { for (const n of nodes) { if (n.item) walk(n.item); else if (n.id) out.set(n.id, n); } };
  walk(items);
  return out;
}

/**
 * What bringing `collection` from `baseText` to `newerText` would change. Requests are tied to operations the way the
 * coverage analysis does (method and address, `{{variables}}` standing for any value), so a request whose address the
 * user turned into variables is still found.
 */
export function planSpecUpdate(collection: AppCollection, baseText: string, newerText: string, source: Pick<SpecSource, 'hostReplacements'> | undefined): UpdatePlan {
  const baseBuilt = builtFrom(baseText, source);
  const newerBuilt = builtFrom(newerText, source);
  const current = flatRequests(collection.item);
  const coverage = analyzeCollectionCoverage(baseText, collection);

  const requests: RequestPlan[] = [];
  const removed: RemovedRequest[] = [];
  const seen = new Set<string>();
  for (const op of coverage.operations) {
    const key = `oa:${op.method.toUpperCase()}:${op.path}`;
    const b = baseBuilt.get(key);
    if (!b) continue;
    const n = newerBuilt.get(key);
    for (const ref of op.requests) {
      const r = ref.id ? current.get(ref.id) : undefined;
      if (!r || !r.id || seen.has(r.id)) continue;
      seen.add(r.id);
      if (!n) { removed.push({ requestId: r.id, name: r.name, operation: `${op.method.toUpperCase()} ${op.path}` }); continue; }
      const changes = [...urlChanges(r.id, b, n, r), ...headerChanges(r.id, b, n, r), ...valueChanges(r.id, b, n, r)];
      if (changes.length) requests.push({ requestId: r.id, name: r.name, operation: `${op.method.toUpperCase()} ${op.path}`, changes });
    }
  }
  return { requests, removed };
}

/**
 * The collection with the chosen changes applied. `accept` holds the ids of the changes to apply (automatic ones and
 * the conflicts the user decided to take); `remove` the ids of the requests to delete. Everything else is as it was.
 */
export function applySpecUpdate(collection: AppCollection, plan: UpdatePlan, accept: Set<string>, remove: Set<string>): { collection: AppCollection; changed: number; removed: number } {
  const byRequest = new Map<string, FieldChange[]>();
  for (const rp of plan.requests) byRequest.set(rp.requestId, rp.changes.filter(c => accept.has(c.id)));
  let changed = 0, removed = 0;
  const walk = (nodes: CollectionItem[]): CollectionItem[] => nodes.flatMap(n => {
    if (n.item) return [{ ...n, item: walk(n.item) }];
    if (n.id && remove.has(n.id)) { removed++; return []; }
    const cs = n.id ? byRequest.get(n.id) : undefined;
    if (!cs?.length) return [n];
    changed += cs.length;
    return [cs.reduce((it, c) => c.apply(it), n)];
  });
  const item = walk(collection.item);
  return { collection: { ...collection, item }, changed, removed };
}
