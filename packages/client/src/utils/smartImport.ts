import { randomUUID } from './randomId';
import type { CollectionItem } from '../types';
import type { AiImportEndpoint } from './ai/aiTypes';
import { draftToItem } from './ai/draftToItem';
import { parseCurlCommand } from './curlUtils';
import { assignFreshIds, parseOpenApiSpec } from './openApiUtils';
import { validatePostmanCollection } from './postmanValidator';

/**
 * Smart import from unstructured documentation (text, Markdown, HTML). Deterministic work first, in this order:
 *   1. secrets found in the text are replaced by {{variables}} (they become a proposed environment);
 *   2. OpenAPI blocks (a whole spec, fenced blocks, a bare `paths:` fragment) are parsed by the OpenAPI importer;
 *   3. curl commands are parsed by the curl importer;
 *   4. only what is left is cut into sections for the model (see api.aiImportDocs).
 * Everything here is local, synchronous and free of network access. Scanners are linear: bounded quantifiers and
 * line/char loops, no nested or ambiguous repetition.
 */

export const MAX_INPUT_CHARS = 1_000_000;
export const MAX_SENT_CHARS = 200_000;
export const MAX_SECTIONS = 20;
export const MAX_ENDPOINTS = 300;
const MIN_REMAINDER_CHARS = 40;
const SCHEMA_URL = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';

// ─── HTML → text ─────────────────────────────────────────────────────────────

/** True when the text looks like an HTML page or fragment (looks at the start only). */
export function looksLikeHtml(text: string): boolean {
  return /<\s{0,5}(?:!doctype|html|body|div|p|h[1-6]|pre|table|ul|ol|section|article)\b/i.test(text.slice(0, 5000));
}

const ENTITIES: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&apos;': "'", '&nbsp;': ' ' };

/** One entity: the common named ones, and any numeric form (`&#39;`, `&#x27;`). Anything invalid is left as written. */
function decodeEntity(m: string): string {
  const named = ENTITIES[m.toLowerCase()];
  if (named !== undefined) return named;
  const code = m[2] === 'x' || m[2] === 'X' ? parseInt(m.slice(3, -1), 16) : parseInt(m.slice(2, -1), 10);
  if (!Number.isInteger(code) || code < 9 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) || (code < 32 && code !== 9 && code !== 10 && code !== 13)) return m;
  return String.fromCodePoint(code);
}

function dropBlocks(html: string, tag: string): string {
  // ASCII-only lower-casing keeps every offset: toLowerCase() turns U+0130 into two characters and shifts the scan.
  const lower = html.replace(/[A-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + 32));
  const open = `<${tag}`;
  const close = `</${tag}`;
  let out = '';
  let i = 0;
  while (i < html.length) {
    let start = lower.indexOf(open, i);
    // `<script` must end at a tag boundary: `<scripture>` is not a script.
    while (start !== -1 && /[A-Za-z0-9-]/.test(lower[start + open.length] ?? '')) start = lower.indexOf(open, start + 1);
    if (start === -1) { out += html.slice(i); break; }
    out += html.slice(i, start);
    const end = lower.indexOf(close, start);
    if (end === -1) break;
    const gt = lower.indexOf('>', end);
    i = gt === -1 ? html.length : gt + 1;
  }
  return out;
}

/** Strip trailing spaces and tabs with a loop (a `[ \t]+\n` regex rescans every whitespace run once per start position). */
function rtrim(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end--;
  return end === line.length ? line : line.slice(0, end);
}

/** Remove `<!-- ... -->` with indexOf only (a lazy regex would rescan to the end for every unterminated opener). */
function dropComments(html: string): string {
  let out = '';
  let i = 0;
  while (i < html.length) {
    const start = html.indexOf('<!--', i);
    if (start === -1) { out += html.slice(i); break; }
    out += `${html.slice(i, start)} `;
    const end = html.indexOf('-->', start + 4);
    if (end === -1) break;
    i = end + 3;
  }
  return out;
}

/**
 * HTML to plain text with light Markdown cues (headings, code fences, list bullets). Scripts and styles are dropped,
 * tags are removed, nothing is rendered or evaluated. One linear pass over the tags.
 */
export function htmlToText(html: string): string {
  const s = dropComments(dropBlocks(dropBlocks(html, 'script'), 'style'));
  const lastGt = s.lastIndexOf('>');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt === -1) { out += s.slice(i); break; }
    out += s.slice(i, lt);
    // A tag needs a letter, `/` or `!` after `<` and a `>` later in the text: check both before scanning for it.
    if (!/[A-Za-z/!]/.test(s[lt + 1] ?? '') || lt > lastGt) { out += '<'; i = lt + 1; continue; }
    const gt = s.indexOf('>', lt);
    const tag = s.slice(lt + 1, Math.min(gt, lt + 40)).trim().toLowerCase();
    const name = /^\/?[a-z][a-z0-9]*/.exec(tag)?.[0] ?? '';
    if (/^h[1-6]$/.test(name)) out += `\n\n${'#'.repeat(Number(name[1]))} `;
    else if (/^\/h[1-6]$/.test(name) || name === '/p' || name === 'p' || name === 'br' || name === '/div' || name === '/tr' || name === '/table' || name === '/ul' || name === '/ol') out += '\n';
    else if (name === 'li') out += '\n- ';
    else if (name === 'pre' || name === '/pre') out += '\n```\n';
    else if (name === 'td' || name === 'th') out += ' ';
    i = gt + 1;
  }
  return out
    .replace(/&(?:lt|gt|amp|quot|apos|nbsp|#x[0-9a-f]{1,6}|#\d{1,7});/gi, decodeEntity)
    .split('\n').map(rtrim).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ─── Secrets → {{variables}} ─────────────────────────────────────────────────

export interface ImportVariable {
  name: string;
  /** The value found in the source (kept on this machine, never sent). Empty for a placeholder. */
  value: string;
  /** A real credential was found (the variable is created as a secret). False for `<token>`-style placeholders. */
  secret: boolean;
}

const SENSITIVE_KEY_RE = /passw|secret|token|api[_-]?key|apikey|credential|private[_-]?key|signature|bearer|access[_-]?key|^pwd$/i;
const NOT_A_VALUE_KEY_RE = /(?:type|expires?|expiry|ttl|length|url|uri|endpoint|header|param|location|name|field|format|scheme|flow|in)s?$/i;
const PASSWORD_KEY_RE = /passw|pwd/i;
const SKIP_KEYS = new Set(['authorization', 'cookie', 'set-cookie', 'proxy-authorization']);
const PLACEHOLDER_RE = /^(?:<[^<>]{1,60}>|\[[^[\]]{1,60}\]|\{[^{}]{1,60}\}|\$\{?\w{1,40}\}?|:\w{1,40}|\.{3,}|…|x{3,}|\*{3,}|-{3,}|your[\w-]{0,45}|replace[\w-]{0,45}|insert[\w-]{0,45}|example[\w-]{0,45}|placeholder[\w-]{0,45}|my[_-][\w-]{1,45}|token|key|secret|password|passwd|api[_-]?key|access[_-]?token|[A-Z][A-Z0-9_]{2,40}_(?:HERE|TOKEN|KEY|SECRET))$/i;
const TYPE_WORD_RE = /^(?:string|number|integer|int|boolean|bool|object|array|null|true|false|none|undefined|required|optional|text|bytes?|uuid|jwt|bearer|basic|json|base64)$/i;

const MAX_VARIABLES = 500;

class Registry {
  list: ImportVariable[] = [];
  private byName = new Set<string>();
  private byValue = new Map<string, string>();
  private counters = new Map<string, number>();
  /** Name for a value: the same credential keeps one variable, a different one gets a numbered name. */
  add(base: string, value: string, secret: boolean): string {
    const root = base.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(\d)/, '_$1').slice(0, 40) || 'secret';
    const key = `${root}\u0000${secret ? 1 : 0}\u0000${value}`;
    const known = this.byValue.get(key);
    if (known) return known;
    // Past the cap a further credential is still removed from the text, but shares one empty variable.
    if (this.list.length >= MAX_VARIABLES) {
      if (!this.byName.has('redacted')) { this.byName.add('redacted'); this.list.push({ name: 'redacted', value: '', secret: false }); }
      return 'redacted';
    }
    let n = this.counters.get(root) ?? 0;
    let name: string;
    do { n++; name = n === 1 ? root : `${root}_${n}`; } while (this.byName.has(name));
    this.counters.set(root, n);
    this.byName.add(name);
    this.byValue.set(key, name);
    this.list.push({ name, value, secret });
    return name;
  }
}

const camel = (header: string) => header.toLowerCase().replace(/[-_]+([a-z0-9])/g, (_m, c: string) => c.toUpperCase());

function protect(reg: Registry, base: string, value: string): string | null {
  if (value.startsWith('{{') || TYPE_WORD_RE.test(value)) return null;
  if (PLACEHOLDER_RE.test(value)) return `{{${reg.add(base, '', false)}}}`;
  return `{{${reg.add(base, value, true)}}}`;
}

// The name may be wrapped in Markdown (`**Authorization**`, `` `Authorization` ``); the separator may be `:`, `=`, a table
// pipe, or the prose "with value" / "value is".
const HEADER_NAME_RE = /(?<![A-Za-z0-9-])(Proxy-Authorization|Authorization|Set-Cookie|Cookie)[*_`]{0,3}["']?[ \t]{0,5}(?:[:=]|\||[ \t]{1,3}with[ \t]{1,3}value|[ \t]{1,3}value[ \t]{1,3}is)[ \t]{0,5}/gi;
/** Longest header value read (a safety bound, far above any real header). A value that reaches it is redacted up to it. */
const HARD_HEADER_VALUE = 20000;

/**
 * Authorization / Proxy-Authorization / Cookie / Set-Cookie values, in every form documentation uses: bare
 * (`Authorization: Bearer x`), quoted inside a curl argument, a JSON / JS key (`"Authorization": "Bearer x"`), Markdown
 * (`**Authorization**: Bearer x`, `` `Authorization`: `Bearer x` ``, a table row, "Authorization with value Bearer x") and
 * `Authorization = Bearer x`. The value is read by a bounded scanner (quotes, wrapping backticks or asterisks and
 * backslash escapes honoured), not a regex:
 *  - quoted / wrapped: up to the closing mark;
 *  - bare Cookie, Set-Cookie and Digest: to the end of the line (a quote, backtick, `&quot;` or table pipe also ends it);
 *  - any other bare value: the scheme and ONE credential token (so a trailing `# comment` or sentence is untouched);
 *  - a template (`Bearer ${token}`) or an existing {{variable}} is left alone.
 * The scheme stays, what follows becomes a variable. A Digest header is replaced as a whole (`response=`, `nonce=`).
 */
function protectHeaders(reg: Registry, text: string): string {
  const edits: Array<[number, number, string]> = [];
  let floor = 0;
  const isQuote = (c: string) => c === '"' || c === "'";
  for (const m of text.matchAll(HEADER_NAME_RE)) {
    const start = (m.index ?? 0) + m[0].length;
    if (start < floor) continue;
    const name = m[1].toLowerCase();
    const isCookie = name.includes('cookie');
    const table = m[0].trimEnd().endsWith('|');
    // Optional wrapper around the value: a quote, or a run of backticks or asterisks (at most two).
    let wrapper = '';
    const c = text[start];
    if (isQuote(c)) wrapper = c;
    else if (c === '`' || c === '*') wrapper = text[start + 1] === c ? c + c : c;
    const from = start + wrapper.length;
    const limit = Math.min(text.length, from + HARD_HEADER_VALUE);
    let i = from;
    let end: number;
    if (wrapper) {
      while (i < limit && text[i] !== '\n' && !text.startsWith(wrapper, i)) { if (text[i] === '\\') i++; i++; }
      end = Math.min(i, limit);
    } else {
      const digest = /^digest[ \t]/i.test(text.slice(from, from + 7));
      const wide = isCookie || digest;
      const sch = !wide ? /^([A-Za-z][\w-]{0,30})[ \t]{1,5}(?=\S)/.exec(text.slice(from, from + 60)) : null;
      i = from + (sch ? sch[0].length : 0);
      while (i < limit) {
        const ch = text[i];
        if (ch === '\n' || ch === '`' || (table && ch === '|') || text.startsWith('&quot;', i)) break;
        if (isQuote(ch) && !(digest && ch === '"')) break;
        // An escaped quote belongs to the value.
        if (ch === '\\' && isQuote(text[i + 1] ?? '')) { i += 2; continue; }
        if (!wide && (ch === ' ' || ch === '\t' || ch === ',' || ch === ';')) break;
        i++;
      }
      end = Math.min(i, limit);
    }
    const value = text.slice(from, end);
    if (!value.trim() || value.startsWith('{{') || value.includes('${')) continue;
    let credFrom = 0;
    let base = isCookie ? 'cookie' : 'token';
    if (!isCookie) {
      const sch = /^([A-Za-z][\w-]{0,30})([ \t]{1,5})/.exec(value);
      if (sch) {
        credFrom = sch[0].length;
        if (/^basic$/i.test(sch[1])) base = 'basicAuth';
        else if (/^digest$/i.test(sch[1])) base = 'digestAuth';
      }
    }
    const cred = value.slice(credFrom).trimEnd();
    if (!cred || cred.startsWith('{{') || cred.startsWith('${')) continue;
    const v = protect(reg, base, cred);
    if (!v) continue;
    edits.push([from + credFrom, from + credFrom + cred.length, v]);
    floor = end;
  }
  let out = '';
  let last = 0;
  for (const [a, b, v] of edits) { out += text.slice(last, a) + v; last = b; }
  return out + text.slice(last);
}

/**
 * Replace the credentials found in documentation text by {{variables}}. Detected: Authorization schemes, API-key and
 * token headers, cookies, `curl -u user:pass`, `user:pass@host`, credential-looking query parameters and
 * key/value pairs (JSON, form, YAML), and well-known token shapes. A documentation placeholder (`<token>`,
 * `YOUR_API_KEY`) becomes an empty variable. The result is what may leave the machine.
 */
export function protectSecrets(text: string): { text: string; variables: ImportVariable[] } {
  const reg = new Registry();
  let s = text;

  s = protectHeaders(reg, s);

  s = s.replace(/(\b(?:x-api-key|api-key|apikey|x-auth-token|x-access-token|x-token|x-secret|x-client-secret)[ \t]{0,5}:[ \t]{0,5})(?!\{\{)([^\s'"\\]{1,500})/gi, (m, head: string, val: string) => {
    const header = head.slice(0, head.indexOf(':')).trim();
    const v = protect(reg, /^(?:x-)?api-?key$/i.test(header) ? 'apiKey' : camel(header), val);
    return v ? `${head}${v}` : m;
  });

  s = s.replace(/(\s(?:-u|--user)[ \t=]{1,5})(['"]?)([^\s:'"]{1,100}):([^\s'"]{1,200})\2/g, (m, head: string, q: string, user: string, pass: string) => {
    if (user.includes('{{') || pass.includes('{{')) return m;
    const u = protect(reg, 'username', user);
    const p = protect(reg, 'password', pass);
    return u && p ? `${head}${q}${u}:${p}${q}` : m;
  });

  s = s.replace(/(\bhttps?:\/\/)([^\s/:@'"<>]{1,100}):([^\s/@'"<>]{1,200})@/gi, (m, scheme: string, user: string, pass: string) => {
    if (user.includes('{{') || pass.includes('{{')) return m;
    const u = protect(reg, 'username', user);
    const p = protect(reg, 'password', pass);
    return u && p ? `${scheme}${u}:${p}@` : m;
  });

  s = s.replace(/([?&])(api[_-]?key|apikey|access[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd|key|sig|signature)=(?!\{\{)([^\s&'"#<>]{1,300})/gi, (m, sep: string, name: string, val: string) => {
    const v = protect(reg, name.toLowerCase().replace(/-/g, '_'), val);
    return v ? `${sep}${name}=${v}` : m;
  });

  s = s.replace(/(?<![\w.-])(["']?)([A-Za-z_][\w.-]{0,39})\1([ \t]{0,20}[:=][ \t]{0,20})(?:"((?:[^"\\\n]|\\.){1,300})"|'((?:[^'\\\n]|\\.){1,300})'|([^\s"'&,;}\]\\]{4,300}))/g,
    (m, kq: string, key: string, sep: string, dq?: string, sq?: string, bare?: string) => {
      if (!SENSITIVE_KEY_RE.test(key) || NOT_A_VALUE_KEY_RE.test(key) || SKIP_KEYS.has(key.toLowerCase())) return m;
      const raw = dq ?? sq ?? bare ?? '';
      // A bare value that opens a structure or a block scalar (`{type: string}`, `[a]`, `|`, `>`, `-`) is schema or YAML, not a secret.
      if (bare !== undefined && /^[{[|>-]/.test(bare)) return m;
      // A short value is only a credential for a password-like key with a closing quote ("password": "abc").
      if (raw.length < 4 && !(bare === undefined && PASSWORD_KEY_RE.test(key))) return m;
      const v = protect(reg, key.toLowerCase().replace(/[.-]+/g, '_'), raw);
      if (!v) return m;
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '';
      return `${kq}${key}${kq}${sep}${quote}${v}${quote}`;
    });

  const shapes: Array<[RegExp, string]> = [
    [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, 'token'],
    [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, 'githubToken'],
    [/\bsk-[A-Za-z0-9_-]{16,}/g, 'apiKey'],
    [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, 'slackToken'],
    [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, 'awsAccessKeyId'],
  ];
  for (const [re, base] of shapes) s = s.replace(re, m => `{{${reg.add(base, m, true)}}}`);

  return { text: s, variables: reg.list };
}

// ─── Deterministic extraction ────────────────────────────────────────────────

export interface Extraction { items: CollectionItem[]; remainder: string; found: number; notes: string[] }

function newId(): string { return randomUUID(); }

function pathName(url: string): string {
  const noHost = url.replace(/^\{\{[^{}]{1,100}\}\}/, '').replace(/^[a-z][a-z0-9+.-]{0,10}:\/\/[^/?#]*/i, '');
  const p = noHost.split(/[?#]/)[0] || '/';
  return p.length > 80 ? `${p.slice(0, 80)}…` : p;
}

/** Collection item for a curl command (same mapping as the "Paste → cURL" importer). */
function curlToItem(parsed: NonNullable<ReturnType<typeof parseCurlCommand>>): CollectionItem {
  const request: CollectionItem['request'] = {
    method: parsed.method,
    url: { raw: parsed.url },
    header: parsed.headers.map(h => ({ key: h.key, value: h.value })),
  };
  if (parsed.bodyMode !== 'none') {
    request.body = {
      mode: parsed.bodyMode,
      raw: parsed.bodyMode === 'raw' ? parsed.bodyRaw : undefined,
      urlencoded: parsed.bodyMode === 'urlencoded' ? parsed.bodyUrlEncoded : undefined,
      formdata: parsed.bodyMode === 'formdata' ? parsed.bodyFormData : undefined,
      options: parsed.bodyMode === 'raw' ? { raw: { language: parsed.bodyRawLang } } : undefined,
    };
  }
  if (parsed.authType === 'basic') {
    request.auth = { type: 'basic', basic: [{ key: 'username', value: parsed.authBasicUser }, { key: 'password', value: parsed.authBasicPass }] };
  }
  return { id: newId(), name: `${parsed.method} ${pathName(parsed.url)}`, request };
}

/** True while a quote opened on this text is still open at its end (escapes honoured outside single quotes). */
function endsInsideQuote(text: string): boolean {
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '\\') i++;
  }
  return quote !== '';
}

const CURL_START_RE = /^[ \t]{0,20}(?:[$>][ \t]{1,3})?curl[ \t]/;
const MAX_CURL_LINES = 80;
const MAX_CURL_CHARS = 30000;

/** curl commands (one or many, with `\` continuations and multi-line quoted bodies) → items; their lines are removed. */
export function extractCurl(text: string): Extraction {
  const lines = text.split('\n');
  const keep: string[] = [];
  const items: CollectionItem[] = [];
  const notes: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!CURL_START_RE.test(lines[i])) { keep.push(lines[i]); i++; continue; }
    let j = i;
    let cmd = lines[i].replace(/^[ \t]{0,20}(?:[$>][ \t]{1,3})?/, '');
    while (j + 1 < lines.length && j - i < MAX_CURL_LINES && cmd.length < MAX_CURL_CHARS) {
      const open = cmd.trimEnd().endsWith('\\') || endsInsideQuote(cmd);
      if (!open) break;
      j++;
      cmd += `\n${lines[j]}`;
    }
    const parsed = endsInsideQuote(cmd) ? null : parseCurlCommand(cmd);
    if (parsed) items.push(curlToItem(parsed));
    else { notes.push(`A curl command could not be parsed: ${cmd.slice(0, 60).replace(/\s+/g, ' ')}…`); for (let k = i; k <= j; k++) keep.push(lines[k]); }
    i = j + 1;
  }
  return { items, remainder: keep.join('\n'), found: items.length, notes };
}

const OA_HEADER_RE = /^\s{0,4}(?:openapi|swagger)\s*:/m;
const OA_JSON_HEADER_RE = /"(?:openapi|swagger)"\s{0,5}:/;
const OA_PATHS_YAML_RE = /^paths\s*:/m;
const OA_PATHS_JSON_RE = /"paths"\s{0,5}:/;
const SPEC_STUB = 'openapi: 3.0.0\ninfo:\n  title: Imported documentation\n  version: 1.0.0\n';

function tryOpenApi(block: string): CollectionItem[] | null {
  const t = block.trim();
  if (!t) return null;
  let spec = t;
  const hasHeader = OA_HEADER_RE.test(t) || OA_JSON_HEADER_RE.test(t);
  if (!hasHeader) {
    if (t.startsWith('{') && OA_PATHS_JSON_RE.test(t)) {
      try { spec = JSON.stringify({ openapi: '3.0.0', info: { title: 'Imported documentation', version: '1.0.0' }, ...JSON.parse(t) }); } catch { return null; }
    } else if (OA_PATHS_YAML_RE.test(t)) spec = SPEC_STUB + t;
    else return null;
  }
  try {
    const { items } = parseOpenApiSpec(spec);
    return items.length ? items : null;
  } catch { return null; }
}

/** OpenAPI documents in the text: the whole text, fenced code blocks, or a bare `paths:` fragment. */
export function extractOpenApi(text: string): Extraction {
  const notes: string[] = [];
  const whole = tryOpenApi(text);
  if (whole && !/^\s{0,4}```/.test(text)) return { items: whole, remainder: '', found: countRequests(whole), notes };
  const lines = text.split('\n');
  const keep: string[] = [];
  const items: CollectionItem[] = [];
  let i = 0;
  while (i < lines.length) {
    const fence = /^[ \t]{0,3}(```+|~~~+)[ \t]{0,5}([\w-]{0,20})/.exec(lines[i]);
    if (!fence) { keep.push(lines[i]); i++; continue; }
    let j = i + 1;
    while (j < lines.length && !lines[j].trimStart().startsWith(fence[1])) j++;
    const lang = fence[2].toLowerCase();
    const body = lines.slice(i + 1, j).join('\n');
    const candidate = !lang || ['yaml', 'yml', 'json', 'openapi', 'swagger'].includes(lang);
    const found = candidate ? tryOpenApi(body) : null;
    if (found) items.push(...found);
    else for (let k = i; k <= Math.min(j, lines.length - 1); k++) keep.push(lines[k]);
    i = j + 1;
  }
  return { items, remainder: keep.join('\n'), found: countRequests(items), notes };
}

export function countRequests(items: CollectionItem[]): number {
  let n = 0;
  for (const it of items) n += it.item ? countRequests(it.item) : it.request ? 1 : 0;
  return n;
}

// ─── Endpoint identity ───────────────────────────────────────────────────────

/** Same rules as the server's `isParamSegment` (documented there): ids, years, versions, e-mails, long opaque tokens. */
function isParamSegment(seg: string, prev = ''): boolean {
  if (!seg) return false;
  if (seg.charCodeAt(0) === 58 /* : */) return true;
  const first = seg[0];
  const last = seg[seg.length - 1];
  if ((first === '{' && last === '}') || (first === '<' && last === '>') || (first === '[' && last === ']')) return true;
  if (/^\d+$/.test(seg)) {
    if (/^(?:19|20)\d{2}$/.test(seg)) return false;
    if (seg.length >= 3) return true;
    return !/^(?:api|rest|v\d+|ver|version|versions)$/i.test(prev);
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return true;
  if (/^[0-9a-f]{24,64}$/i.test(seg)) return true;
  const at = seg.indexOf('@');
  if (at > 0 && at === seg.lastIndexOf('@')) {
    const domain = seg.slice(at + 1);
    if (domain.includes('.') && !domain.startsWith('.') && !domain.endsWith('.')) return true;
  }
  return seg.length >= 20 && !seg.includes('-') && /\d/.test(seg) && /^[A-Za-z0-9_.~%=]+$/.test(seg);
}

/** Same identity as the server's `endpointKey`: "GET /users/:id", host, query and parameter names ignored. */
export function endpointKey(method: string, url: string): string {
  let u = (typeof url === 'string' ? url.trim() : '').slice(0, 2000);
  const cut = u.search(/[?#]/);
  if (cut !== -1) u = u.slice(0, cut);
  if (u.startsWith('{{')) {
    const close = u.indexOf('}}');
    if (close !== -1 && close <= 102) u = u.slice(close + 2);
  } else {
    const scheme = u.indexOf('://');
    if (scheme !== -1 && scheme <= 10) {
      const slash = u.indexOf('/', scheme + 3);
      u = slash === -1 ? '/' : u.slice(slash);
    }
  }
  const raw = u.split('/').filter(Boolean).map(x => x.slice(0, 200));
  const segs = raw.map((x, i) => (isParamSegment(x, i > 0 ? raw[i - 1] : '') ? ':id' : x.toLowerCase()));
  return `${String(method || '').toUpperCase()} /${segs.join('/')}`;
}

function itemUrl(item: CollectionItem): string {
  const u = item.request?.url;
  return typeof u === 'string' ? u : u?.raw ?? '';
}

export function itemKey(item: CollectionItem): string {
  return endpointKey(item.request?.method ?? 'GET', itemUrl(item));
}

/** Flatten requests with their folder path. */
export function flattenRequests(items: CollectionItem[], path: string[] = []): Array<{ item: CollectionItem; path: string[] }> {
  const out: Array<{ item: CollectionItem; path: string[] }> = [];
  for (const it of items) {
    if (it.item) out.push(...flattenRequests(it.item, [...path, it.name]));
    else if (it.request) out.push({ item: it, path });
  }
  return out;
}

/** Keep the first request of each endpoint (earlier lists win: OpenAPI and curl over the model). */
export function dedupeItems(lists: CollectionItem[][]): { items: CollectionItem[]; removed: number } {
  const seen = new Set<string>();
  let removed = 0;
  const filter = (items: CollectionItem[]): CollectionItem[] => {
    const out: CollectionItem[] = [];
    for (const it of items) {
      if (it.item) { const kids = filter(it.item); if (kids.length) out.push({ ...it, item: kids }); continue; }
      const k = itemKey(it);
      if (seen.has(k)) { removed++; continue; }
      seen.add(k);
      out.push(it);
    }
    return out;
  };
  return { items: lists.flatMap(l => filter(l)), removed };
}

// ─── Sections ────────────────────────────────────────────────────────────────

const MIN_SECTION_TOKENS = 100;

/** Section size, in characters, that fits the context limit next to the prompt, the known-endpoint list and the answer. */
export function sectionChars(maxContextTokens: number): number {
  const tokens = Math.floor(maxContextTokens * 0.3) - 600;
  // Below ~100 usable tokens the prompt alone fills the budget the server enforces: no section can be sent.
  if (tokens < MIN_SECTION_TOKENS) return 0;
  return Math.min(60000, tokens * 4);
}

/** Cut text into sections of at most `maxChars`: at headings first, then blank lines, then hard. */
export function splitSections(text: string, maxChars: number): string[] {
  const lines = text.split('\n');
  const sections: string[] = [];
  let cur: string[] = [];
  let len = 0;
  const flush = (upTo = cur.length) => {
    const part = cur.slice(0, upTo).join('\n').trim();
    if (part) sections.push(part);
    cur = cur.slice(upTo);
    len = cur.reduce((n, l) => n + l.length + 1, 0);
  };
  for (const line of lines) {
    const pieces = line.length > maxChars ? Array.from({ length: Math.ceil(line.length / maxChars) }, (_, k) => line.slice(k * maxChars, (k + 1) * maxChars)) : [line];
    for (const piece of pieces) {
      if (/^#{1,6}\s/.test(piece) && len >= maxChars * 0.3) flush();
      if (len + piece.length + 1 > maxChars && cur.length) {
        let cut = -1;
        for (let k = cur.length - 1; k > cur.length * 0.6; k--) if (!cur[k].trim()) { cut = k; break; }
        flush(cut > 0 ? cut : cur.length);
      }
      cur.push(piece);
      len += piece.length + 1;
    }
  }
  flush();
  return sections;
}

// ─── Analysis ────────────────────────────────────────────────────────────────

export interface DocsAnalysis {
  /** The text after HTML conversion and secret replacement: this is what the model would see (in sections). */
  protectedText: string;
  variables: ImportVariable[];
  openApiItems: CollectionItem[];
  curlItems: CollectionItem[];
  notes: string[];
  /** The part nothing deterministic could handle. */
  remainder: string;
  sections: string[];
  /** Characters in `remainder` (all sections, before the cap). */
  remainderChars: number;
  /** The remainder is above the caps: only the first sections would be sent. */
  truncated: boolean;
  /** Characters that would be sent (after the cap). */
  sentChars: number;
  inputChars: number;
}

/** Deterministic analysis. Throws when the input exceeds MAX_INPUT_CHARS. */
export function analyzeDocs(raw: string, maxContextTokens = 8000): DocsAnalysis {
  if (raw.length > MAX_INPUT_CHARS) throw new Error(`The text is larger than ${MAX_INPUT_CHARS.toLocaleString('en-US')} characters. Split it, or import only the relevant sections.`);
  const normalized = raw.replace(/\r\n?/g, '\n');
  const text = looksLikeHtml(normalized) ? htmlToText(normalized) : normalized;
  // OpenAPI first, on the text as written: a spec is never rewritten by the secret pass, whose output is for the model.
  const oa = extractOpenApi(text);
  const prot = protectSecrets(oa.remainder);
  const curl = extractCurl(prot.text);
  const remainder = curl.remainder.replace(/^```[\w-]{0,20}\n[ \t\n]{0,40}```$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  const meaningful = remainder.replace(/[\s`#*_>|-]+/g, '').length >= MIN_REMAINDER_CHARS;
  const sectionSize = sectionChars(maxContextTokens);
  const all = meaningful && sectionSize > 0 ? splitSections(remainder, sectionSize) : [];
  const contextNotes = meaningful && sectionSize === 0
    ? [`The context limit (${maxContextTokens} tokens) is too small to send documentation to the AI. Raise it to about 2,500 tokens or more in Settings > AI.`]
    : [];
  let sections = all;
  let sent = 0;
  const capped: string[] = [];
  for (const sec of all) {
    if (capped.length >= MAX_SECTIONS || sent + sec.length > MAX_SENT_CHARS) break;
    capped.push(sec);
    sent += sec.length;
  }
  const truncated = capped.length < all.length;
  sections = capped;
  return {
    protectedText: prot.text, variables: prot.variables, openApiItems: oa.items, curlItems: curl.items, notes: [...oa.notes, ...curl.notes, ...contextNotes],
    remainder: meaningful ? remainder : '', sections, remainderChars: meaningful ? remainder.length : 0, truncated, sentChars: sent, inputChars: raw.length,
  };
}

// ─── From model output to items ──────────────────────────────────────────────

/** Variable names referenced as {{name}} in items. */
export function referencedVariables(items: CollectionItem[]): string[] {
  const names: string[] = [];
  const scan = (t: string) => { for (const m of t.matchAll(/\{\{\s{0,3}([A-Za-z_][\w.-]{0,59})\s{0,3}\}\}/g)) if (!m[1].startsWith('$') && !names.includes(m[1])) names.push(m[1]); };
  for (const { item } of flattenRequests(items)) {
    const r = item.request;
    scan(itemUrl(item));
    for (const h of r?.header ?? []) { scan(h.key); scan(h.value); }
    const b = r?.body;
    if (b?.raw) scan(b.raw);
    for (const p of [...(b?.urlencoded ?? []), ...(b?.formdata ?? [])]) { scan(p.key); scan(p.value ?? ''); }
    for (const a of [...(r?.auth?.bearer ?? []), ...(r?.auth?.basic ?? []), ...(r?.auth?.apikey ?? [])]) scan(String(a.value ?? ''));
  }
  return names;
}

/** Model endpoints → items grouped in folders by `folder`. The model never writes Postman JSON: draftToItem does. */
export function endpointsToItems(endpoints: AiImportEndpoint[]): CollectionItem[] {
  const root: CollectionItem[] = [];
  const folders = new Map<string, CollectionItem>();
  for (const e of endpoints) {
    const { folder, description, ...draft } = e;
    const item = draftToItem(draft);
    if (description) item.request = { ...item.request!, description };
    if (!folder) { root.push(item); continue; }
    let f = folders.get(folder);
    if (!f) { f = { id: newId(), name: folder, item: [] }; folders.set(folder, f); root.push(f); }
    f.item!.push(item);
  }
  return root;
}

export interface Rejected { name: string; errors: string[] }

/** Keep only the requests that pass the Postman v2.1 schema on their own; list the others with the reasons. */
export function validateEach(items: CollectionItem[], validate: typeof validatePostmanCollection = validatePostmanCollection): { items: CollectionItem[]; rejected: Rejected[] } {
  const rejected: Rejected[] = [];
  const walk = (list: CollectionItem[]): CollectionItem[] => {
    const out: CollectionItem[] = [];
    for (const it of list) {
      if (it.item) { const kids = walk(it.item); if (kids.length) out.push({ ...it, item: kids }); continue; }
      const r = validate({ info: { name: 'check', schema: SCHEMA_URL }, item: [it] });
      if (r.valid) out.push(it);
      else rejected.push({ name: it.name || itemUrl(it), errors: r.errors.slice(0, 3) });
    }
    return out;
  };
  return { items: walk(items), rejected };
}

export interface BuiltCollection {
  collection: { _id: string; info: { name: string; schema: string }; item: CollectionItem[] };
  rejected: Rejected[];
  count: number;
  /** The collection as a whole passed the Postman v2.1 schema. When false it must not be imported. */
  valid: boolean;
  /** Requests removed because the same endpoint was already in the list. */
  duplicates: number;
}

/** Final collection: ids refreshed, every request validated, the whole checked once more. */
export function buildCollection(name: string, lists: CollectionItem[][], id: string, validate: typeof validatePostmanCollection = validatePostmanCollection): BuiltCollection {
  const { items: merged, removed } = dedupeItems(lists);
  const { items, rejected } = validateEach(assignFreshIds(merged), validate);
  const collection = { _id: id, info: { name: name.trim() || 'Imported documentation', schema: SCHEMA_URL }, item: items };
  const whole = validate(collection);
  if (!whole.valid) rejected.push({ name: 'collection', errors: whole.errors.slice(0, 3) });
  return { collection, rejected, count: countRequests(items), valid: whole.valid, duplicates: removed };
}

/** Variables of the proposed environment: detected credentials and placeholders, plus any other {{name}} the items use. */
export function proposeEnvironment(variables: ImportVariable[], items: CollectionItem[]): Array<{ key: string; value: string; enabled: true; secret?: boolean }> {
  const out = variables.map(v => ({ key: v.name, value: v.value, enabled: true as const, ...(v.secret ? { secret: true } : {}) }));
  for (const name of referencedVariables(items)) if (!out.some(v => v.key === name)) out.push({ key: name, value: '', enabled: true as const });
  return out;
}
