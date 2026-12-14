/**
 * Find the values of a captured session that should become variables (tokens, ids, hosts, repeated parameters)
 * and rewrite the imported requests to use them. Nothing here is applied without the user's review: `detectCandidates`
 * only proposes, `applyVariables` does what the user kept.
 *
 * Captured data is untrusted: no backtracking patterns on it, bounded work, names restricted to [A-Za-z0-9_].
 */
import { buildJsonAccessExpression } from './testSnippetUtils';
import { isSecretKey } from '@apilix/core/schema-rules';
import { globMatch } from './captureRules';
import type { CaptureEntry, CollectionItem, CollectionEvent, CaptureRule } from '../types';

export type CandidateKind = 'host' | 'token' | 'id' | 'param' | 'custom';
/** What to do with a value: keep it in an environment variable, keep it as a secret one, or read it from the earlier response. */
export type CandidateMode = 'env' | 'secret' | 'capture';
export type Place = 'url' | 'path' | 'query' | 'header' | 'body';

export interface Occurrence { entryId: string; place: Place; key?: string }
export interface SourceRef { entryId: string; path: (string | number)[] }

export interface Candidate {
  id: string;
  value: string;
  name: string;
  kind: CandidateKind;
  reason: string;
  occurrences: Occurrence[];
  /** The value looks like a credential: proposed as a secret and masked in the review. */
  secret: boolean;
  /** An earlier response of the session returned this value: it can be captured instead of typed. */
  source?: SourceRef;
  mode: CandidateMode;
  enabled: boolean;
}

export const MAX_CANDIDATES = 60;
const MAX_ENTRIES = 500;
const MAX_VALUE_LEN = 4096;
const MAX_JSON_NODES = 5000;
const MAX_JSON_DEPTH = 12;
const MIN_VALUE_LEN = 6;

const JWT_RE = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_RE = /^[0-9a-f]{24,}$/i;
const OPAQUE_RE = /^[A-Za-z0-9_\-+/=]{24,}$/;
const DIGITS_RE = /^[0-9]{6,}$/;
const CAPTURE_NAME_RE = /^(id|uuid|guid|token|access_?token|refresh_?token|id_?token|jwt|session_?id|api_?key|csrf\w*|xsrf\w*|nonce|state|code)$|(_id|Id|_token|Token)$/;
const BEARER_RE = /^(bearer|basic|token)\s+(\S+)$/i;
const NOISE_HEADERS = new Set([
  'accept', 'accept-encoding', 'accept-language', 'cache-control', 'connection', 'content-length', 'content-type',
  'host', 'origin', 'pragma', 'referer', 'user-agent', 'upgrade-insecure-requests', 'cookie', 'dnt', 'te',
]);

function isNoiseHeader(name: string): boolean {
  const n = name.toLowerCase();
  return n.startsWith(':') || n.startsWith('sec-') || NOISE_HEADERS.has(n);
}

/** A value that is opaque by its shape alone (JWT, uuid, long hex or base64-like string with letters and digits). */
export function opaqueShape(value: string): 'jwt' | 'uuid' | 'opaque' | null {
  if (value.length > MAX_VALUE_LEN) return null;
  if (JWT_RE.test(value)) return 'jwt';
  if (UUID_RE.test(value)) return 'uuid';
  if (HEX_RE.test(value)) return 'opaque';
  if (OPAQUE_RE.test(value) && /[0-9]/.test(value) && /[A-Za-z]/.test(value)) return 'opaque';
  return null;
}

/** A variable name made of [A-Za-z0-9_], not starting with a digit. */
export function sanitizeVarName(raw: string): string {
  let out = '';
  let upperNext = false;
  for (const ch of raw.slice(0, 80)) {
    if (/[A-Za-z0-9]/.test(ch)) { out += upperNext && out ? ch.toUpperCase() : ch; upperNext = false; }
    else upperNext = out.length > 0;
  }
  if (!out) return 'value';
  return /^[0-9]/.test(out) ? `v${out}` : out;
}

function hostName(origin: string): string {
  try {
    const hostname = new URL(origin).hostname;
    if (hostname === 'localhost' || /^[0-9.]+$/.test(hostname) || hostname.includes(':')) return 'baseUrl';
    const parts = hostname.split('.').filter(p => p && !/^(www|api)$/i.test(p));
    const generic = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac']);
    const labels = parts.length > 2 && generic.has(parts[parts.length - 2]) ? parts.slice(0, -1) : parts;
    const base = labels.length > 1 ? labels[labels.length - 2] : labels[0] ?? 'base';
    return sanitizeVarName(`${base} url`);
  } catch { return 'baseUrl'; }
}

// ─── Walking a request ───────────────────────────────────────────────────────

interface Leaf { place: Place; key: string; value: string; entryId: string }

function jsonLeaves(text: string, place: Place, entryId: string, out: Leaf[]) {
  let data: unknown;
  try { data = JSON.parse(text); } catch { return; }
  let nodes = 0;
  const walk = (v: unknown, path: string, depth: number) => {
    if (nodes++ > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) return;
    if (typeof v === 'string' || typeof v === 'number') {
      out.push({ place, key: path, value: String(v), entryId });
    } else if (Array.isArray(v)) {
      v.slice(0, 50).forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1));
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 100)) walk(x, path ? `${path}.${k}` : k, depth + 1);
    }
  };
  walk(data, '', 0);
}

function lastKey(path: string): string {
  const i = path.lastIndexOf('.');
  return (i >= 0 ? path.slice(i + 1) : path).replace(/\[\d+\]$/, '');
}

function requestLeaves(entry: CaptureEntry): { leaves: Leaf[]; origin: string | null } {
  const leaves: Leaf[] = [];
  let origin: string | null = null;
  try {
    let u: URL;
    try { u = new URL(entry.url); origin = u.origin; } catch {
      // A saved request may start with a {{variable}}: read the path and query after it
      u = new URL(entry.url.replace(/^\{\{[^}]*\}\}/, ''), 'http://placeholder.invalid');
    }
    const segs = u.pathname.split('/');
    segs.forEach((seg, i) => {
      if (!seg) return;
      let value = seg;
      try { value = decodeURIComponent(seg); } catch { /* keep */ }
      const shape = opaqueShape(value);
      if (shape === 'uuid' || shape === 'opaque' || DIGITS_RE.test(value)) {
        const prev = i > 0 ? segs[i - 1] : '';
        leaves.push({ place: 'path', key: prev || 'id', value, entryId: entry.id });
      }
    });
    u.searchParams.forEach((value, key) => leaves.push({ place: 'query', key, value, entryId: entry.id }));
  } catch { /* not an absolute URL */ }

  for (const [name, raw] of Object.entries(entry.requestHeaders ?? {})) {
    if (isNoiseHeader(name)) continue;
    const m = BEARER_RE.exec(raw.slice(0, MAX_VALUE_LEN));
    leaves.push({ place: 'header', key: name, value: m ? m[2] : raw, entryId: entry.id });
  }

  if (entry.requestBody && entry.requestBody.length <= 1_000_000) {
    const ct = (entry.requestHeaders?.['content-type'] ?? entry.requestHeaders?.['Content-Type'] ?? '').toLowerCase();
    if (ct.includes('application/json') || /^\s*[{[]/.test(entry.requestBody)) {
      jsonLeaves(entry.requestBody, 'body', entry.id, leaves);
    } else if (ct.includes('application/x-www-form-urlencoded')) {
      try { new URLSearchParams(entry.requestBody).forEach((value, key) => leaves.push({ place: 'body', key, value, entryId: entry.id })); } catch { /* ignore */ }
    }
  }
  return { leaves: leaves.filter(l => !l.value.includes('{{')), origin };
}

/** Where a value appears in the JSON body of an earlier response, as a path from the root. */
function findInResponse(entry: CaptureEntry, value: string): (string | number)[] | null {
  const body = entry.responseBody;
  if (!body || body.length > 1_000_000 || !body.includes(value)) return null;
  let data: unknown;
  try { data = JSON.parse(body); } catch { return null; }
  let nodes = 0;
  let found: (string | number)[] | null = null;
  const walk = (v: unknown, path: (string | number)[], depth: number) => {
    if (found || nodes++ > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) return;
    if ((typeof v === 'string' || typeof v === 'number') && String(v) === value) { found = path; return; }
    if (Array.isArray(v)) v.slice(0, 50).forEach((x, i) => walk(x, [...path, i], depth + 1));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 100)) walk(x, [...path, k], depth + 1);
  };
  walk(data, [], 0);
  return found;
}

// ─── Detection ───────────────────────────────────────────────────────────────

/** Why a leaf is worth a variable, or null. `repeated` = the same value is sent by several requests. */
function judge(leaf: Leaf, repeated: boolean): { kind: CandidateKind; reason: string; secret: boolean } | null {
  const { value, key } = leaf;
  if (value.length < 4 || value.length > MAX_VALUE_LEN) return null;
  const name = lastKey(key);
  const shape = opaqueShape(value);
  const secretKey = isSecretKey(name);
  if (leaf.place === 'header' && !/^authorization$/i.test(key) && !secretKey && !shape) return null;
  if (shape === 'jwt') return { kind: 'token', reason: 'JWT', secret: true };
  if (secretKey && value.length >= 6) return { kind: 'token', reason: `“${name}” looks like a credential`, secret: true };
  if (CAPTURE_NAME_RE.test(name) && value.length >= MIN_VALUE_LEN) return { kind: /id$/i.test(name) ? 'id' : 'token', reason: `“${name}” is an identifier`, secret: shape !== null && !/id$/i.test(name) };
  if (leaf.place === 'path') return { kind: 'id', reason: 'identifier in the path', secret: false };
  if (shape) return { kind: shape === 'uuid' ? 'id' : 'token', reason: shape === 'uuid' ? 'UUID' : 'opaque value', secret: shape !== 'uuid' };
  if (repeated && value.length >= MIN_VALUE_LEN && !/^(true|false|null|undefined)$/i.test(value)) return { kind: 'param', reason: 'same value in several requests', secret: false };
  return null;
}

/** Propose the values that should be variables, with a suggested name and, when an earlier response returned them, where. */
export function detectCandidates(allEntries: CaptureEntry[], rules: CaptureRule[] = []): Candidate[] {
  const activeRules = rules.filter(r => r.enabled);
  // A rule needs a value that is not a flag or a small number: those would be replaced inside unrelated text
  const ruleValueOk = (v: string) => v.length >= 3 && v.length <= MAX_VALUE_LEN && !/^(true|false|null)$/i.test(v) && !(/^[0-9]+$/.test(v) && v.length < 6);
  const ruleFor = (leaf: Leaf) => activeRules.find(r => (r.where === 'any' || r.where === leaf.place) && ruleValueOk(leaf.value)
    && globMatch(r.key, /[.[]/.test(r.key) ? leaf.key : lastKey(leaf.key)));
  const entries = [...allEntries].filter(e => e.state !== 'failed').sort((a, b) => a.timestamp - b.timestamp).slice(0, MAX_ENTRIES);
  const walked = entries.map(e => requestLeaves(e));

  // How many distinct requests send each value
  const seenIn = new Map<string, Set<string>>();
  for (const w of walked) for (const l of w.leaves) {
    if (l.value.length < MIN_VALUE_LEN || l.value.length > MAX_VALUE_LEN) continue;
    const s = seenIn.get(l.value) ?? new Set<string>();
    s.add(l.entryId);
    seenIn.set(l.value, s);
  }

  const byValue = new Map<string, Candidate>();
  const usedNames = new Set<string>();
  const uniqueName = (base: string) => {
    let name = sanitizeVarName(base);
    for (let i = 2; usedNames.has(name.toLowerCase()); i++) name = `${sanitizeVarName(base)}${i}`;
    usedNames.add(name.toLowerCase());
    return name;
  };

  // Hosts (several requests to the same origin)
  const origins = new Map<string, Set<string>>();
  walked.forEach((w, i) => { if (w.origin) { const s = origins.get(w.origin) ?? new Set<string>(); s.add(entries[i].id); origins.set(w.origin, s); } });
  for (const [origin, ids] of origins) {
    if (byValue.size >= MAX_CANDIDATES) break;
    byValue.set(origin, {
      id: `c${byValue.size}`, value: origin, name: uniqueName(hostName(origin)), kind: 'host',
      reason: ids.size > 1 ? `${ids.size} requests use this server` : 'server address', occurrences: [...ids].map(entryId => ({ entryId, place: 'url' as Place })),
      secret: false, mode: 'env', enabled: origins.size <= 3,
    });
  }

  // Leaves a rule matches go first, so a rule's name and secret flag win for a value seen elsewhere too
  const ordered = walked.flatMap(w => w.leaves).sort((a, b) => Number(!!ruleFor(b)) - Number(!!ruleFor(a)));
  for (const leaf of ordered) {
    const repeated = (seenIn.get(leaf.value)?.size ?? 0) > 1;
    const rule = ruleFor(leaf);
    const verdict = rule
      ? { kind: 'custom' as CandidateKind, reason: `rule: ${rule.key} → ${rule.variable}`, secret: rule.secret }
      : judge(leaf, repeated);
    if (!verdict) continue;
    let cand = byValue.get(leaf.value);
    if (!cand) {
      if (byValue.size >= MAX_CANDIDATES) continue;
      const key = lastKey(leaf.key);
      const base = rule ? rule.variable : /^authorization$/i.test(leaf.key) ? 'token' : (leaf.place === 'path' && /^[A-Za-z]/.test(leaf.key) ? `${leaf.key.replace(/s$/i, '')} id` : key || 'value');
      cand = {
        id: `c${byValue.size}`, value: leaf.value, name: uniqueName(base), kind: verdict.kind, reason: verdict.reason,
        occurrences: [], secret: verdict.secret, mode: verdict.secret ? 'secret' : 'env', enabled: true,
      };
      byValue.set(leaf.value, cand);
    }
    if (!cand.occurrences.some(o => o.entryId === leaf.entryId && o.place === leaf.place && o.key === leaf.key)) {
      cand.occurrences.push({ entryId: leaf.entryId, place: leaf.place, key: leaf.key });
    }
  }

  // Values an earlier response returned: propose capturing them
  const index = new Map(entries.map((e, i) => [e.id, i]));
  for (const cand of byValue.values()) {
    if (cand.kind === 'host') continue;
    const first = Math.min(...cand.occurrences.map(o => index.get(o.entryId) ?? Infinity));
    for (let i = 0; i < first && i < entries.length; i++) {
      const path = findInResponse(entries[i], cand.value);
      if (path) { cand.source = { entryId: entries[i].id, path }; cand.mode = 'capture'; break; }
    }
  }
  return [...byValue.values()];
}

// ─── Applying ────────────────────────────────────────────────────────────────

/** A value in the forms it can take inside a request (plain, URL-encoded, JSON-escaped). */
function forms(value: string): string[] {
  const set = new Set<string>([value]);
  set.add(encodeURIComponent(value));
  set.add(JSON.stringify(value).slice(1, -1));
  return [...set].filter(Boolean).sort((a, b) => b.length - a.length);
}

/** Ranges of `{{...}}` references already in the text: never rewritten. */
function referenceRanges(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let i = text.indexOf('{{');
  while (i !== -1) {
    const end = text.indexOf('}}', i + 2);
    if (end === -1) break;
    out.push([i, end + 2]);
    i = text.indexOf('{{', end + 2);
  }
  return out;
}

/** All replacements in one pass over the text: the longest match wins and a replacement is never searched again. */
function substitute(text: string, reps: Replacement[]): { text: string; count: number } {
  if (!text || reps.length === 0) return { text, count: 0 };
  const protectedRanges = referenceRanges(text);
  const hits: Array<{ start: number; end: number; ref: string }> = [];
  const seenForms = new Set<string>();
  for (const r of reps) {
    for (const f of forms(r.value)) {
      if (seenForms.has(f)) continue;
      seenForms.add(f);
      let at = text.indexOf(f);
      while (at !== -1) {
        const end = at + f.length;
        if (!protectedRanges.some(([a, b]) => at < b && end > a)) hits.push({ start: at, end, ref: r.ref });
        at = text.indexOf(f, at + 1);
      }
    }
  }
  hits.sort((x, y) => x.start - y.start || (y.end - y.start) - (x.end - x.start));
  let out = '';
  let pos = 0;
  let count = 0;
  for (const h of hits) {
    if (h.start < pos) continue;
    out += text.slice(pos, h.start) + h.ref;
    pos = h.end;
    count++;
  }
  return { text: out + text.slice(pos), count };
}

/** Number of places in a request where the value would be replaced (the figure the review shows). */
export function countInItem(item: CollectionItem, value: string): number {
  return rewriteItem(item, [{ value, ref: '' }], true).count;
}

interface Replacement { value: string; ref: string; origin?: boolean }

function rewriteItem(item: CollectionItem, reps: Replacement[], keepName = false): { item: CollectionItem; count: number } {
  const req = item.request;
  if (!req) return { item, count: 0 };
  let count = 0;
  const sub = (text: string): string => { const x = substitute(text, reps); count += x.count; return x.text; };
  let urlOut: typeof req.url = req.url;
  if (typeof req.url === 'string') {
    urlOut = sub(req.url);
  } else if (req.url) {
    const url = { ...req.url };
    if (typeof url.raw === 'string') url.raw = sub(url.raw);
    if (url.query) url.query = url.query.map(q => ({ ...q, value: typeof q.value === 'string' ? sub(q.value) : q.value }));
    if (Array.isArray(url.path)) url.path = url.path.map(seg => (typeof seg === 'string' ? sub(seg) : seg));
    for (const r of reps) {
      if (r.origin && typeof url.raw === 'string' && url.raw.startsWith(r.ref)) { url.host = [r.ref]; delete url.protocol; delete url.port; }
    }
    urlOut = url;
  }
  const header = (req.header ?? []).map(h => ({ ...h, value: typeof h.value === 'string' && !h.disabled ? sub(h.value) : h.value }));
  let body = req.body;
  if (body?.mode === 'raw' && typeof body.raw === 'string') body = { ...body, raw: sub(body.raw) };
  else if (body?.mode === 'urlencoded' && body.urlencoded) body = { ...body, urlencoded: body.urlencoded.map(p => ({ ...p, value: typeof p.value === 'string' ? sub(p.value) : p.value })) };
  return { item: { ...item, name: keepName ? item.name : sub(item.name), request: { ...req, url: urlOut, header, body } }, count };
}

export interface AppliedVariables {
  /** Items to import, in the order of `entries`. */
  items: CollectionItem[];
  /** Values to store in the environment. */
  envValues: Array<{ key: string; value: string; secret: boolean }>;
  /** Variables read from an earlier response by a script added to its request. */
  captured: string[];
}

function captureScript(name: string, path: (string | number)[]): string[] {
  const access = buildJsonAccessExpression(path);
  return [
    `// Apilix capture: save the value as {{${name}}} for the next requests`,
    'try {',
    `  const v = ${access};`,
    `  if (v !== undefined && v !== null) apx.environment.set(${JSON.stringify(name)}, String(v));`,
    '} catch (_) { /* the response has no such field */ }',
  ];
}

function withCaptureScripts(item: CollectionItem, scripts: string[][]): CollectionItem {
  const events: CollectionEvent[] = [...(item.event ?? [])];
  const test = events.find(e => e.listen === 'test');
  const lines = scripts.flat();
  if (test) {
    const exec = Array.isArray(test.script.exec) ? test.script.exec : String(test.script.exec ?? '').split('\n');
    events[events.indexOf(test)] = { ...test, script: { ...test.script, exec: [...exec, ...lines] } };
  } else {
    events.push({ listen: 'test', script: { type: 'text/javascript', exec: lines } });
  }
  return { ...item, event: events };
}

/**
 * Rewrite the imported items with the variables the user kept. `items[i]` is the converted `entries[i]`.
 * A captured value is replaced only in the requests that come after the response it is read from.
 */
export function applyVariables(entries: CaptureEntry[], items: CollectionItem[], chosen: Candidate[], opts: { keepNames?: boolean } = {}): AppliedVariables {
  const order = entries.map((e, i) => ({ e, i })).sort((a, b) => a.e.timestamp - b.e.timestamp || a.i - b.i).map(x => x.i);
  const rank = new Map(order.map((i, r) => [entries[i].id, r]));
  const inSet = new Set(entries.map(e => e.id));
  const usedNames = new Set<string>();
  const kept = chosen
    .filter(c => c.enabled && c.name && c.value)
    // A capture needs its source among the imported requests; otherwise keep the value as an environment one
    .map(c => (c.mode === 'capture' && !(c.source && inSet.has(c.source.entryId)) ? { ...c, mode: 'env' as const, source: undefined } : c))
    // One variable per name: the first wins
    .filter(c => { const n = c.name.toLowerCase(); if (usedNames.has(n)) return false; usedNames.add(n); return true; });
  const envValues: AppliedVariables['envValues'] = [];
  const captured: string[] = [];
  const scripts = new Map<string, string[][]>();
  const seenEnv = new Set<string>();

  for (const c of kept) {
    if (c.mode === 'capture' && c.source) {
      const s = scripts.get(c.source.entryId) ?? [];
      s.push(captureScript(c.name, c.source.path));
      scripts.set(c.source.entryId, s);
      captured.push(c.name);
    } else if (!seenEnv.has(c.name)) {
      seenEnv.add(c.name);
      envValues.push({ key: c.name, value: c.value, secret: c.mode === 'secret' || c.secret });
    }
  }

  const out = items.map((item, i) => {
    const entry = entries[i];
    const reps: Replacement[] = [];
    for (const c of kept) {
      if (c.mode === 'capture' && c.source) {
        const from = rank.get(c.source.entryId);
        if (from === undefined || (rank.get(entry.id) ?? 0) <= from) continue;
      }
      reps.push({ value: c.value, ref: `{{${c.name}}}`, origin: c.kind === 'host' });
    }
    // Longest values first so a value that contains another is replaced whole
    reps.sort((a, b) => b.value.length - a.value.length);
    let next = rewriteItem(item, reps, opts.keepNames).item;
    const own = scripts.get(entry.id);
    if (own) next = withCaptureScripts(next, own);
    return next;
  });
  return { items: out, envValues, captured };
}
