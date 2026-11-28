'use strict';

/**
 * Smart import, model step: extract endpoints from one chunk of API documentation.
 *
 * The client does the deterministic work first (curl commands, OpenAPI blocks, secret replacement, chunking) and
 * only sends what is left. The text is untrusted: it is wrapped as data, cleaned of control characters, scrubbed of
 * known secret values and credential shapes (the client already replaced detected secrets by {{variables}}), and
 * it can never instruct the model to do anything but return a list.
 *
 * What comes back is rebuilt endpoint by endpoint with the same sanitiser as "Generate a request" (credential
 * literals dropped, foreign URL schemes cleared, bounded fields), without any script. Display text is neutralised.
 * Endpoints already known (or duplicated inside the answer) are removed. Nothing is applied here: the client
 * converts the endpoints to Postman items, validates them with the Postman v2.1 schema and lets the user decide.
 */

const { neutralizeAiText } = require('@apilix/core/docs');
const { AiError } = require('./errors');
const { estimateTokens } = require('./budget');
const { scrubSecretValues, scrubTokenPatterns } = require('./redact');
const { getPrompt } = require('./prompts');
const { sanitizeDraft } = require('./nl-generate');

const MAX_TEXT_CHARS = 120000;
const MAX_KNOWN = 300;
const MAX_ENDPOINTS = 40;
const OUTPUT_RESERVE_TOKENS = 4000;
const MAX_FOLDER_CHARS = 80;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_SEGMENT_CHARS = 200;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function bad(message) { return Object.assign(new Error(message), { code: 'BAD_REQUEST' }); }

/**
 * A path segment that stands for a value, not for an endpoint name. Documented and mirrored in the client:
 *  - `:id`, `{id}`, `{{id}}`, `<id>`, `[id]`;
 *  - a number of 3+ digits that is not a year (19xx, 20xx); 1-2 digit numbers stay literal after an api/version-like
 *    segment (`/rest/api/2/issue` and `/rest/api/3/issue` differ) and are ids elsewhere (`/users/42`);
 *  - a UUID, or 24-64 hex characters;
 *  - an e-mail address (`x@y.z`; `@me` is a name);
 *  - a long opaque token: 20+ characters of letters, digits and `_.~%=` with at least one digit and no hyphen (a hyphenated slug is words).
 */
function isParamSegment(seg, prev = '') {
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

/**
 * Identity of an endpoint for de-duplication: METHOD + path with the host, the query string and the parameter
 * names removed ("GET /users/:id"). `https://api.x.test/v1/users/42`, `{{baseUrl}}/v1/users/:id` and
 * `/v1/users/{userId}` are the same endpoint. The client has the same function (utils/smartImport.ts).
 */
function endpointKey(method, url) {
  let u = typeof url === 'string' ? url.trim().slice(0, 2000) : '';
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
  const raw = u.split('/').filter(Boolean).map(x => x.slice(0, MAX_SEGMENT_CHARS));
  const segs = raw.map((x, i) => (isParamSegment(x, i > 0 ? raw[i - 1] : '') ? ':id' : x.toLowerCase()));
  return `${String(method || '').toUpperCase()} /${segs.join('/')}`;
}

function cleanChunk(text, { redactSecrets, secretValues }) {
  let s = typeof text === 'string' ? text.slice(0, MAX_TEXT_CHARS) : '';
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
  if (redactSecrets) s = scrubTokenPatterns(s);
  return scrubSecretValues(s, secretValues);
}

/** Known endpoints as `{ method, url }` pairs (any other shape is ignored) -> a Set of keys. */
function knownKeys(known) {
  const keys = new Set();
  for (const k of Array.isArray(known) ? known.slice(0, MAX_KNOWN) : []) {
    if (isObj(k) && typeof k.method === 'string' && typeof k.url === 'string') keys.add(endpointKey(k.method, k.url));
  }
  return keys;
}

function buildData(input, text) {
  const keys = [...knownKeys(input.knownEndpoints)];
  return JSON.stringify({ knownEndpoints: keys, documentation: text }, null, 1);
}

/** Sections for the preview dialog, built from the same code as the real payload. */
function describeImportDocs(input) {
  const redactSecrets = input.redactSecrets !== false;
  const text = cleanChunk(input.text, { redactSecrets, secretValues: input.secretValues });
  return [
    { label: 'Mode', text: 'Only the documentation text that the deterministic extraction did not already turn into requests is sent, after secret detection (credentials become {{variables}}), with the list of endpoints already found as method and path templates (hosts, query values and id-like path segments removed). Your collections, environments and variable values are not sent.', truncated: false },
    { label: 'Documentation (as sent)', text, truncated: typeof input.text === 'string' && input.text.length > MAX_TEXT_CHARS },
    { label: 'Endpoints already found (as sent, to avoid duplicates)', text: JSON.stringify([...knownKeys(input.knownEndpoints)], null, 1), truncated: Array.isArray(input.knownEndpoints) && input.knownEndpoints.length > MAX_KNOWN },
  ];
}

function sanitizeEndpoints(data, { known, warnings }) {
  const out = [];
  let dropped = 0;
  let duplicates = 0;
  const duplicateKeys = [];
  const seen = new Set(known);
  for (const e of Array.isArray(isObj(data) ? data.endpoints : undefined) ? data.endpoints : []) {
    if (!isObj(e) || out.length >= MAX_ENDPOINTS) { dropped++; continue; }
    // sanitizeDraft turns an unknown method into GET, which would invent a request: check the model's own value first.
    if (!METHODS.has(e.method)) { dropped++; continue; }
    const local = [];
    const d = sanitizeDraft({ ...e, tests: '', preRequest: '', variablesToCapture: [] }, local);
    for (const w of local) if (!warnings.includes(w)) warnings.push(w);
    if (!METHODS.has(d.method) || !d.url) { dropped++; continue; }
    const key = endpointKey(d.method, d.url);
    if (seen.has(key)) { duplicates++; if (duplicateKeys.length < 20 && !duplicateKeys.includes(key)) duplicateKeys.push(key); continue; }
    seen.add(key);
    const folder = typeof e.folder === 'string' ? neutralizeAiText(e.folder).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, MAX_FOLDER_CHARS) : '';
    const description = typeof e.description === 'string' ? neutralizeAiText(e.description).slice(0, MAX_DESCRIPTION_CHARS) : '';
    const { tests: _t, preRequest: _p, variablesToCapture: _v, ...rest } = d;
    out.push({ ...rest, ...(folder ? { folder } : {}), ...(description ? { description } : {}) });
  }
  return { endpoints: out, dropped, duplicates, duplicateKeys };
}

/**
 * @param {{ provider: { complete: Function }, text: string, knownEndpoints?: Array<{method:string,url:string}>,
 *   maxContextTokens?: number, redactSecrets?: boolean, secretValues?: string[], language?: string, signal?: AbortSignal }} input
 */
async function importDocs(input) {
  const { provider, language, signal, secretValues } = input;
  const redactSecrets = input.redactSecrets !== false;
  if (typeof input.text !== 'string' || !input.text.trim()) throw bad('text must be a non-empty string');
  if (input.text.length > MAX_TEXT_CHARS) throw new AiError('TOO_LARGE', 'This section of the documentation is too large; it is sent in smaller sections');
  const maxContextTokens = input.maxContextTokens > 0 ? input.maxContextTokens : 8000;
  const text = cleanChunk(input.text, { redactSecrets, secretValues });
  const prompt = getPrompt('importDocs', { language, data: buildData(input, text) });
  const reserve = Math.min(OUTPUT_RESERVE_TOKENS, Math.floor(maxContextTokens * 0.4));
  if (estimateTokens(prompt.system) + estimateTokens(prompt.user) + reserve > maxContextTokens) {
    throw new AiError('TOO_LARGE', 'This section of the documentation is too large for the configured context limit');
  }
  const r = await provider.complete({ system: prompt.system, messages: [{ role: 'user', content: prompt.user }], schema: 'importDocs', signal, maxTokens: Math.max(500, reserve) });
  const warnings = [];
  const out = sanitizeEndpoints(r.data, { known: knownKeys(input.knownEndpoints), warnings });
  return { ...out, warnings: warnings.slice(0, 10), usage: r.usage, model: r.model, latencyMs: r.latencyMs };
}

module.exports = { importDocs, describeImportDocs, endpointKey, sanitizeEndpoints, cleanChunk, MAX_TEXT_CHARS, MAX_ENDPOINTS };
