import type { CollectionItem } from '../types';

/**
 * Test data for the collection runner, without any AI: deterministic values by type (valid, boundary, invalid,
 * unicode, injection-lite), one row per case, columns aligned to the variables the request uses.
 *
 * Every row changes ONE field from a valid baseline, so a failing row points at one validation. The same row
 * shape (`DataGenRow`) is produced by the AI route, so one preview table and one CSV builder serve both.
 *
 * Scope: "injection-lite" is a short list of input-validation payloads (quotes, tags, template and format
 * characters, path separators, over-long strings). It is not a scanner: there are no network, destructive or
 * command payloads here, and nothing enumerates targets. It is meant for APIs the user is responsible for.
 */

export type DataGenCategory = 'valid' | 'boundary' | 'invalid' | 'unicode' | 'injection-lite';
export type DataGenFieldType = 'string' | 'integer' | 'number' | 'boolean' | 'email' | 'date' | 'datetime' | 'uuid' | 'url' | 'unknown';

export const DATA_GEN_CATEGORIES: ReadonlyArray<{ key: DataGenCategory; label: string; hint: string }> = [
  { key: 'valid', label: 'Valid', hint: 'Realistic values that should be accepted' },
  { key: 'boundary', label: 'Boundary', hint: 'Empty, null, limits, zero, negative, very large' },
  { key: 'invalid', label: 'Invalid', hint: 'Wrong type or format' },
  { key: 'unicode', label: 'Unicode', hint: 'Accents, CJK, emoji, right-to-left, combining and zero-width characters' },
  { key: 'injection-lite', label: 'Injection (lite)', hint: 'Input-validation payloads only: quotes, tags, format characters, long strings' },
];

export const DATA_GEN_FIELD_TYPES: DataGenFieldType[] = ['unknown', 'string', 'integer', 'number', 'boolean', 'email', 'date', 'datetime', 'uuid', 'url'];

export const MAX_ROWS = 200;
/** Columns per dataset (the AI route accepts no more). */
export const MAX_FIELDS = 30;
/** Names a variable cannot have as a dataset column: they are the dataset's own columns (or unsafe object keys). Same list as the server. */
export const RESERVED_COLUMNS: ReadonlySet<string> = new Set(['case', 'expected_status', 'category', '__proto__', 'constructor', 'prototype']);
export const isReservedColumn = (name: string) => RESERVED_COLUMNS.has(name);
export const DEFAULT_OK_STATUS = 200;
export const DEFAULT_INVALID_STATUS = 400;

export interface DataGenField {
  name: string;
  type: DataGenFieldType;
  /** Unset counts as required: an empty value is expected to be rejected. */
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  enum?: string[];
}

export interface DataGenRow {
  case: string;
  category: DataGenCategory;
  expected_status: number;
  values: Record<string, string>;
  source?: 'local' | 'ai';
}

export interface DataGenOptions {
  okStatus?: number;
  invalidStatus?: number;
}

interface Mutation {
  label: string;
  category: DataGenCategory;
  value: string;
  /** true = should be accepted, false = should be rejected, null = depends on the API. */
  valid: boolean | null;
}

const STRINGISH: ReadonlySet<DataGenFieldType> = new Set(['string', 'unknown', 'email', 'url']);
const rep = (ch: string, n: number) => ch.repeat(Math.max(0, n));

// ─── Valid values ────────────────────────────────────────────────────────────

function hex(n: number, len: number): string {
  return (n >>> 0).toString(16).padStart(len, '0').slice(-len);
}

/** A valid value of the field. `i` varies it (deterministically) from one row to the next. */
/** First candidate (longest to shortest) that respects the length bounds; the shortest one when none does. Short ones are padded up to minLength. */
function fitLength(candidates: string[], f: DataGenField): string {
  const max = f.maxLength;
  let pick = candidates.find(c => max === undefined || c.length <= max) ?? candidates[candidates.length - 1];
  if (f.minLength && pick.length < f.minLength) pick = pick.replace(/^([^@/]*)/, (m0) => m0 + rep('x', f.minLength! - pick.length));
  return pick;
}

export function validValue(f: DataGenField, i = 0): string {
  if (f.enum && f.enum.length) return f.enum[i % f.enum.length];
  switch (f.type) {
    case 'integer': {
      const lo = f.min ?? 0;
      const hi = f.max ?? lo + 1000;
      const v = Math.min(hi, Math.max(lo, 1 + i));
      return String(Math.trunc(v));
    }
    case 'number': {
      const lo = f.min ?? 0;
      const hi = f.max ?? lo + 1000;
      return String(Math.min(hi, Math.max(lo, 1.5 + i)));
    }
    case 'boolean': return i % 2 === 0 ? 'true' : 'false';
    case 'email': return fitLength([`user${i + 1}@example.com`, `u${i + 1}@example.com`, `u${i + 1}@ex.co`, `${i + 1}@e.co`], f);
    case 'date': return `2024-0${(i % 9) + 1}-1${i % 9}`;
    case 'datetime': return `2024-0${(i % 9) + 1}-1${i % 9}T10:30:00Z`;
    case 'uuid': return `${hex(0x123e4567 + i, 8)}-e89b-42d3-a456-${hex(0x426614174000 + i, 12)}`;
    case 'url': return fitLength([`https://example.com/item/${i + 1}`, `https://example.com/${i + 1}`, `https://e.co/${i + 1}`, `http://e.co/${i + 1}`], f);
    default: {
      let s = i === 0 ? 'sample' : `sample${i + 1}`;
      if (f.minLength && s.length < f.minLength) s += rep('x', f.minLength - s.length);
      if (f.maxLength !== undefined && s.length > f.maxLength) s = s.slice(0, f.maxLength);
      return s;
    }
  }
}

// ─── Mutations by type ───────────────────────────────────────────────────────

function m(category: DataGenCategory, label: string, value: string, valid: boolean | null): Mutation {
  return { category, label, value, valid };
}

function boundaryCases(f: DataGenField): Mutation[] {
  const required = f.required !== false;
  const out: Mutation[] = [m('boundary', 'empty', '', !required), m('boundary', 'text "null"', 'null', f.type === 'string' || f.type === 'unknown' ? true : false)];
  switch (f.type) {
    case 'integer': {
      const { min, max } = f;
      out.push(m('boundary', 'zero', '0', min === undefined || min <= 0 ? (max === undefined || max >= 0 ? true : false) : false));
      out.push(m('boundary', 'minus one', '-1', min === undefined ? null : min <= -1));
      if (min !== undefined) { out.push(m('boundary', 'at minimum', String(min), true)); out.push(m('boundary', 'below minimum', String(min - 1), false)); }
      if (max !== undefined) { out.push(m('boundary', 'at maximum', String(max), true)); out.push(m('boundary', 'above maximum', String(max + 1), false)); }
      if (min === undefined && max === undefined) {
        out.push(m('boundary', 'int32 maximum', '2147483647', true));
        out.push(m('boundary', 'beyond int32', '2147483648', null));
        out.push(m('boundary', 'int32 minimum', '-2147483648', null));
      }
      break;
    }
    case 'number': {
      const { min, max } = f;
      out.push(m('boundary', 'zero', '0', min === undefined || min <= 0 ? (max === undefined || max >= 0 ? true : false) : false));
      out.push(m('boundary', 'negative decimal', '-0.5', min === undefined ? null : min <= -0.5));
      out.push(m('boundary', 'tiny decimal', '0.0000001', null));
      if (min !== undefined) { out.push(m('boundary', 'at minimum', String(min), true)); out.push(m('boundary', 'below minimum', String(min - 1), false)); }
      if (max !== undefined) { out.push(m('boundary', 'at maximum', String(max), true)); out.push(m('boundary', 'above maximum', String(max + 1), false)); }
      if (min === undefined && max === undefined) out.push(m('boundary', 'very large', '1e308', null));
      break;
    }
    case 'boolean': break;
    case 'date':
      out.push(m('boundary', 'leap day', '2024-02-29', true), m('boundary', 'earliest', '0001-01-01', null), m('boundary', 'latest', '9999-12-31', null), m('boundary', 'epoch', '1970-01-01', true));
      break;
    case 'datetime':
      out.push(m('boundary', 'epoch', '1970-01-01T00:00:00Z', true), m('boundary', 'beyond 2038', '2038-01-19T03:14:08Z', null), m('boundary', 'end of day with milliseconds', '2024-01-15T23:59:59.999Z', true));
      break;
    case 'uuid':
      out.push(m('boundary', 'nil uuid', '00000000-0000-0000-0000-000000000000', null), m('boundary', 'upper case', validValue(f, 0).toUpperCase(), true));
      break;
    case 'email':
      out.push(m('boundary', 'shortest', 'a@b.co', true), m('boundary', '64-char local part', `${rep('a', 64)}@example.com`, true), m('boundary', '65-char local part', `${rep('a', 65)}@example.com`, false));
      break;
    case 'url':
      out.push(m('boundary', 'localhost', 'http://localhost', true), m('boundary', '2000-char path', `https://example.com/${rep('a', 1980)}`, null));
      break;
    default: {
      out.push(m('boundary', 'whitespace only', '   ', !required));
      out.push(m('boundary', 'one character', 'a', f.minLength !== undefined && f.minLength > 1 ? false : true));
      if (f.minLength !== undefined && f.minLength > 0) out.push(m('boundary', 'at minimum length', rep('a', f.minLength), true));
      if (f.minLength !== undefined && f.minLength > 1) out.push(m('boundary', 'below minimum length', rep('a', f.minLength - 1), false));
      if (f.maxLength !== undefined) {
        out.push(m('boundary', 'at maximum length', rep('a', f.maxLength), true));
        out.push(m('boundary', 'above maximum length', rep('a', f.maxLength + 1), false));
      } else {
        out.push(m('boundary', '256 characters', rep('a', 256), null), m('boundary', '5000 characters', rep('a', 5000), null));
      }
    }
  }
  if (f.enum && f.enum.length > 1) {
    out.push(m('boundary', 'last allowed value', f.enum[f.enum.length - 1], true));
  }
  return out;
}

function invalidCases(f: DataGenField): Mutation[] {
  const bad = (label: string, value: string) => m('invalid', label, value, false);
  if (f.enum && f.enum.length) return [bad('not an allowed value', '__not_allowed__'), bad('wrong case', f.enum[0].toUpperCase() === f.enum[0] ? f.enum[0].toLowerCase() : f.enum[0].toUpperCase())];
  switch (f.type) {
    case 'integer': return [bad('letters', 'abc'), bad('decimal', '1.5'), bad('thousands separator', '1,000'), bad('hexadecimal', '0x10'), bad('NaN', 'NaN'), bad('double sign', '--1')];
    case 'number': return [bad('letters', 'abc'), bad('decimal comma', '1,5'), bad('NaN', 'NaN'), bad('Infinity', 'Infinity'), bad('two dots', '1..2')];
    case 'boolean': return [bad('yes', 'yes'), bad('maybe', 'maybe'), bad('two', '2'), bad('misspelled', 'tru')];
    case 'email': return [bad('no at sign', 'plainaddress'), bad('no local part', '@example.com'), bad('no domain', 'user@'), bad('two at signs', 'user@@example.com'), bad('space in local part', 'user name@example.com'), bad('no top-level domain', 'user@example')];
    case 'date': return [bad('29 February, non-leap year', '2023-02-29'), bad('month 13', '2024-13-01'), bad('day 0', '2024-01-00'), bad('day-first format', '31/12/2024'), bad('text', 'not-a-date')];
    case 'datetime': return [bad('hour 25', '2024-01-15T25:00:00Z'), bad('space instead of T', '2024-01-15 10:30:00'), bad('text', 'tomorrow'), bad('minute 61', '2024-01-15T10:61:00Z')];
    case 'uuid': return [bad('text', 'not-a-uuid'), bad('one digit short', '123e4567-e89b-12d3-a456-42661417400'), bad('non-hex digit', 'g23e4567-e89b-12d3-a456-426614174000')];
    case 'url': return [bad('spaces', 'not a url'), bad('missing colon', 'http//example.com'), bad('port out of range', 'https://example.com:99999'), bad('no scheme', '://example.com')];
    default: return [m('invalid', 'tab and newline only', '\t\n', false)];
  }
}

const UNICODE_VALUES: Array<[string, string]> = [
  ['accents', 'héllo wörld çà'],
  ['CJK', '日本語テキスト 中文 한국어'],
  ['emoji', '😀🎉👍🏽'],
  ['right-to-left', 'مرحبا بالعالم'],
  ['full-width', 'Ｆｕｌｌｗｉｄｔｈ'],
  ['combining mark', 'é ñ'],
  ['zero-width space', 'a​b'],
  ['bidirectional override', 'abc‮def‬'],
];

function unicodeCases(f: DataGenField): Mutation[] {
  if (!STRINGISH.has(f.type) || (f.enum && f.enum.length)) return [];
  if (f.type === 'url') return [m('unicode', 'internationalised path', 'https://example.com/café/日本', null)];
  if (f.type === 'email') return [m('unicode', 'accents in local part', 'üser@example.com', null), m('unicode', 'CJK local part', '用户@example.com', null), m('unicode', 'emoji local part', '😀@example.com', false)];
  return UNICODE_VALUES.map(([label, value]) => m('unicode', label, f.maxLength !== undefined ? [...value].slice(0, f.maxLength).join('') : value, true));
}

// No `{{` anywhere (the runner would read it as a variable) and no payload that reads, runs, waits or calls out.
const INJECTION_VALUES: Array<[string, string]> = [
  ['single quote', "'"],
  ['double quote', '"'],
  ['backslash', '\\'],
  ['quote-comment', "x'--"],
  ['always-true condition', "' OR '1'='1"],
  ['script tag', '<script>alert(1)</script>'],
  ['image tag with handler', '<img src=x onerror=alert(1)>'],
  ['tag-closing quote', '"><b>x</b>'],
  ['format string', '%s%s%s'],
  ['template expression', '${7*7}'],
  ['path separators', '..%2f..%2f'],
  ['encoded NUL', 'a%00b'],
  ['encoded CRLF', 'a%0d%0aX-Test: 1'],
  ['formula', '=1+1'],
  ['5000-character string', rep('A', 5000)],
];

function injectionCases(f: DataGenField): Mutation[] {
  if (!STRINGISH.has(f.type) || (f.enum && f.enum.length)) return [];
  if (f.type === 'email') return [m('injection-lite', 'quote in local part', "a'b@example.com", null), m('injection-lite', 'tag in local part', '"<b>"@example.com', null), m('injection-lite', 'very long local part', `${rep('a', 300)}@example.com`, false)];
  if (f.type === 'url') return [m('injection-lite', 'quote in query', "https://example.com/?q='", null), m('injection-lite', 'tag in query', 'https://example.com/?q=<b>', null), m('injection-lite', 'very long query', `https://example.com/?q=${rep('A', 3000)}`, null)];
  return INJECTION_VALUES.map(([label, value]) => m('injection-lite', label, f.maxLength !== undefined && value.length > f.maxLength ? value.slice(0, f.maxLength) : value, null));
}

/** Every mutation of one field, for the given categories (valid rows are baselines, not mutations). */
export function fieldMutations(f: DataGenField, categories: DataGenCategory[]): Mutation[] {
  const out: Mutation[] = [];
  if (categories.includes('boundary')) out.push(...boundaryCases(f));
  if (categories.includes('invalid')) out.push(...invalidCases(f));
  if (categories.includes('unicode')) out.push(...unicodeCases(f));
  if (categories.includes('injection-lite')) out.push(...injectionCases(f));
  return out;
}

function statusFor(mut: Pick<Mutation, 'valid' | 'category'>, o: Required<DataGenOptions>): number {
  // Invalid cases are rejected by definition; injection-lite payloads are expected to be rejected or sanitised.
  if (mut.category === 'injection-lite' || mut.category === 'invalid') return o.invalidStatus;
  return mut.valid === false ? o.invalidStatus : o.okStatus;
}

/**
 * Deterministic rows for the given fields. Categories are interleaved so that a small `count` still covers
 * all of them, and the fields are interleaved inside a category. At most MAX_ROWS rows, whatever `count` says.
 */
export function generateLocalRows(fields: DataGenField[], categories: DataGenCategory[], count: number, options: DataGenOptions = {}): DataGenRow[] {
  const o: Required<DataGenOptions> = { okStatus: options.okStatus ?? DEFAULT_OK_STATUS, invalidStatus: options.invalidStatus ?? DEFAULT_INVALID_STATUS };
  const limit = Math.max(0, Math.min(MAX_ROWS, Math.floor(Number.isFinite(count) ? count : 0)));
  const fs = fields.filter(f => f && typeof f.name === 'string' && f.name && !isReservedColumn(f.name));
  if (!fs.length || !limit || !categories.length) return [];
  const baseline = (i: number): Record<string, string> => {
    const v: Record<string, string> = {};
    for (const f of fs) Object.defineProperty(v, f.name, { value: validValue(f, i), enumerable: true, writable: true, configurable: true });
    return v;
  };
  const queues = new Map<DataGenCategory, Array<() => DataGenRow>>();
  const wanted = categories.filter((c, i) => categories.indexOf(c) === i);
  if (wanted.includes('valid')) {
    // Valid rows are not bounded by a list: as many as asked.
    queues.set('valid', Array.from({ length: limit }, (_, i) => () => ({
      case: `valid: baseline ${i + 1}`, category: 'valid' as const, expected_status: o.okStatus, values: baseline(i), source: 'local' as const,
    })));
  }
  const perField = fs.map(f => ({ f, list: fieldMutations(f, wanted) }));
  for (const cat of wanted) {
    if (cat === 'valid') continue;
    const q: Array<() => DataGenRow> = [];
    const depth = Math.max(0, ...perField.map(p => p.list.filter(x => x.category === cat).length));
    for (let level = 0; level < depth; level++) {
      for (const { f, list } of perField) {
        const mut = list.filter(x => x.category === cat)[level];
        if (!mut) continue;
        q.push(() => {
          const values = baseline(0);
          Object.defineProperty(values, f.name, { value: mut.value, enumerable: true, writable: true, configurable: true });
          return { case: `${cat}: ${f.name} ${mut.label}`, category: cat, expected_status: statusFor(mut, o), values, source: 'local' as const };
        });
      }
    }
    queues.set(cat, q);
  }
  const rows: DataGenRow[] = [];
  const cursors = new Map<DataGenCategory, number>();
  let progressed = true;
  while (rows.length < limit && progressed) {
    progressed = false;
    for (const cat of wanted) {
      const q = queues.get(cat);
      const at = cursors.get(cat) ?? 0;
      if (!q || at >= q.length || rows.length >= limit) continue;
      rows.push(q[at]());
      cursors.set(cat, at + 1);
      progressed = true;
    }
  }
  return rows;
}

// ─── CSV ─────────────────────────────────────────────────────────────────────

const PLAIN_NUMBER_RE = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/**
 * CSV cell. Quoted when it has a comma, quote, line break or edge whitespace (the runner trims unquoted cells).
 * With `formulaGuard`, a cell a spreadsheet would run as a formula (leading `= + - @`, tab or CR; plain numbers
 * excepted) gets a leading apostrophe. Use it for files meant to be OPENED in a spreadsheet, not for the file
 * fed straight to the runner: there the payload must reach the API unchanged.
 */
export function escapeCsvValue(value: string, { formulaGuard = false }: { formulaGuard?: boolean } = {}): string {
  let v = value;
  if (formulaGuard && v && /^[=+\-@\t\r]/.test(v) && !PLAIN_NUMBER_RE.test(v)) v = `'${v}`;
  if (/[",\r\n]/.test(v) || (v !== v.trim())) return `"${v.replace(/"/g, '""')}"`;
  return v;
}

export const CSV_META_COLUMNS = ['case', 'expected_status'] as const;

/** CSV built from structured rows only: header `case,expected_status,<columns>`, never more than MAX_ROWS rows. */
export function buildCsv(rows: DataGenRow[], columns: string[], options: { formulaGuard?: boolean } = {}): string {
  const cols = columns.filter((c, i) => columns.indexOf(c) === i && !(CSV_META_COLUMNS as readonly string[]).includes(c));
  const guard = { formulaGuard: options.formulaGuard === true };
  // Header cells are names we control; the guard still applies in case a name starts with a formula character.
  const lines = [[...CSV_META_COLUMNS, ...cols].map(c => escapeCsvValue(c, guard)).join(',')];
  for (const r of rows.slice(0, MAX_ROWS)) {
    const cells = [r.case, String(r.expected_status), ...cols.map(c => (Object.prototype.hasOwnProperty.call(r.values, c) ? r.values[c] : ''))];
    lines.push(cells.map(c => escapeCsvValue(String(c ?? ''), guard)).join(','));
  }
  return `${lines.join('\n')}\n`;
}

// ─── Fields of a request ─────────────────────────────────────────────────────

const VAR_REF_G = /\{\{\s*([A-Za-z_][\w.-]{0,59})\s*\}\}/g;
const SENSITIVE_NAME_RE = /(?:passw(?:or)?d|passwd|pwd|secret|token|api[_-]?key|apikey|credential|private[_-]?key|signature|authorization)/i;
const INFRA_NAME_RE = /^(?:base_?url|host|hostname|origin|url|environment|env|port|scheme|protocol)$/i;

function variableNames(text: string): string[] {
  const out: string[] = [];
  for (const mt of text.matchAll(VAR_REF_G)) out.push(mt[1]);
  return out;
}

function itemTexts(item: CollectionItem): string[] {
  const req = item.request;
  if (!req) return [];
  const parts: string[] = [];
  parts.push(typeof req.url === 'string' ? req.url : req.url?.raw ?? '');
  for (const h of req.header ?? []) if (!h.disabled) parts.push(h.key, h.value);
  const b = req.body;
  if (b?.mode === 'raw' && b.raw) parts.push(b.raw);
  for (const p of [...(b?.urlencoded ?? []), ...(b?.formdata ?? [])]) if (!p.disabled) parts.push(p.key, p.value ?? '');
  return parts.filter(p => typeof p === 'string' && p);
}

function bodyTexts(items: CollectionItem[]): string[] {
  return items.map(i => i.request?.body).filter(b => b?.mode === 'raw' && b.raw).map(b => b!.raw as string);
}

const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

/** Guess a type from a variable name and, when it sits in a JSON body, the key it fills (and whether it is quoted). */
export function inferFieldType(name: string, jsonKey?: string, quoted = true): DataGenFieldType {
  const k = snake(jsonKey ?? name);
  if (/e_?mail/.test(k)) return 'email';
  if (/uuid|guid/.test(k)) return 'uuid';
  if (/(?:^|_)(?:url|uri|link|website|href)$/.test(k)) return 'url';
  if (/date_?time|timestamp|_at$/.test(k)) return 'datetime';
  if (/(?:^|_)(?:date|birthday|dob)$|^date_/.test(k)) return 'date';
  if (/^(?:is|has|can|should)_|(?:^|_)(?:enabled|active|flag|bool|boolean)$/.test(k)) return 'boolean';
  if (/(?:^|_)(?:age|count|qty|quantity|page|limit|offset|size|year|index|number|num)$/.test(k)) return 'integer';
  if (jsonKey !== undefined && !quoted) return 'number';
  return jsonKey !== undefined ? 'string' : 'unknown';
}

function escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&'); }

/** Where a variable sits in a JSON body: `"key": "{{var}}"` or `"key": {{var}}`. */
function jsonContext(name: string, bodies: string[]): { key: string; quoted: boolean } | null {
  const re = new RegExp(`"([^"\\\\\\n]{1,100})"\\s*:\\s*("?)\\{\\{\\s*${escapeRe(name)}\\s*\\}\\}`);
  for (const b of bodies) {
    const mt = re.exec(b);
    if (mt) return { key: mt[1], quoted: mt[2] === '"' };
  }
  return null;
}

export interface InferredField extends DataGenField {
  /** The name is one of the dataset's own columns (`case`, `expected_status`...): it cannot be generated. */
  reserved: boolean;
  /** Suggested default for the column checkbox: credentials and infrastructure variables start unchecked. */
  suggested: boolean;
}

/**
 * Variables referenced by the requests (URL, headers, query, body), with a guessed type. A variable whose name looks
 * like a credential, one flagged secret, and infrastructure names (baseUrl, host...) are suggested OFF.
 */
export function inferFieldsFromItems(items: CollectionItem[], secretNames: ReadonlySet<string> = new Set()): InferredField[] {
  const names: string[] = [];
  for (const it of items) for (const t of itemTexts(it)) for (const n of variableNames(t)) if (!n.startsWith('$') && !names.includes(n)) names.push(n);
  const bodies = bodyTexts(items);
  return names.slice(0, 50).map(name => {
    const ctx = jsonContext(name, bodies);
    return {
      name,
      type: inferFieldType(name, ctx?.key, ctx?.quoted),
      reserved: isReservedColumn(name),
      suggested: !isReservedColumn(name) && !secretNames.has(name) && !SENSITIVE_NAME_RE.test(name) && !INFRA_NAME_RE.test(name),
    };
  });
}
