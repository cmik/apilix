'use strict';

/**
 * Test data generation: the model proposes rows (one per runner iteration) for the variables of one request.
 *
 * What leaves: field NAMES, types and constraints, the categories and the row count, plus the optional sentence
 * typed by the user for this call. Never a body, a header or a variable value. In shape-only mode
 * (`sendResponseBodies: false`) the constraints that can carry data (allowed values) and the free sentence are
 * withheld as well: only names, types and numeric/length limits leave.
 *
 * What comes back is untrusted: schema-checked, then rebuilt row by row. Unknown columns are dropped, values are
 * bounded and scrubbed, rows carrying a payload outside the input-validation scope (data destruction, command
 * execution, time-based probes, calls to other hosts) are discarded, and the row count is capped here, whatever
 * the model returned. The CSV is NOT taken from the model: the client builds it from these structured rows.
 *
 * Scope: "injection-lite" is input validation on targets the user configured; there is no scanning or enumeration.
 */

const { neutralizeAiText } = require('@apilix/core/docs');
const { AiError } = require('./errors');
const { estimateTokens } = require('./budget');
const { scrubSecretValues, scrubTokenPatterns } = require('./redact');
const { getPrompt, stripDelimiters } = require('./prompts');

const MAX_ROWS = 200;
const MAX_FIELDS = 30;
const MAX_VALUE_CHARS = 1000;
const MAX_CASE_CHARS = 80;
const MAX_CONSTRAINT_CHARS = 500;
const MAX_ENUM = 20;
const MAX_ENUM_CHARS = 60;
const OUTPUT_CAP_TOKENS = 8000;
const BASE_OUTPUT_TOKENS = 300;
const CATEGORIES = ['valid', 'boundary', 'invalid', 'unicode', 'injection-lite'];
const FIELD_TYPES = ['string', 'integer', 'number', 'boolean', 'email', 'date', 'datetime', 'uuid', 'url', 'unknown'];
const FIELD_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,59}$/;
const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype', 'case', 'expected_status', 'category']);

// Payloads outside "input validation". Each pattern is a flat literal sequence with bounded gaps: linear on the
// (<= 1000 char) values it is applied to.
const BLOCKED_PAYLOADS = [
  /\b(?:drop|truncate|alter)\s{1,10}(?:table|database|schema|user|index|view)\b/i,
  /\bdelete\s{1,10}from\b/i,
  /\binsert\s{1,10}into\b/i,
  /\bupdate\s{1,10}\w{1,40}\s{1,10}set\b/i,
  /\bunion\s{1,10}(?:all\s{1,10})?select\b/i,
  /\b(?:sleep|pg_sleep|benchmark|load_file|xp_cmdshell|dbms_pipe|dbms_lock)\s{0,5}\(/i,
  /\bwaitfor\s{1,10}delay\b/i,
  /\bxp_cmdshell\b/i,
  /\bexec(?:ute)?\s{0,10}(?:\(|@)|\bexec(?:ute)?\s{1,10}(?:master\b|sp_|xp_)/i,
  /\binto\s{1,10}(?:out|dump)file\b/i,
  /\$\(|`/,
  /(?:^|[;&|\s])(?:rm|curl|wget|nc|ncat|bash|sh|zsh|powershell|cmd)\s{1,10}-{0,2}[\w/.]/i,
  /\b(?:ldap|gopher|dict|ftp|ftps|file|jar|smb|sftp|tftp|ssh|telnet|rmi|jndi):/i,
  /\/etc\/(?:passwd|shadow)|\bboot\.ini\b|\bwin\.ini\b/i,
  /<\s{0,5}script[^>]{0,100}\bsrc\s{0,5}=/i,
  /\bhttps?:\/\/(?!(?:[\w-]{1,60}\.)?example\.(?:com|org|net)(?![\w.-])|localhost(?![\w.-])|127\.0\.0\.1(?![\w.-]))/i,
];

/** True when a value is outside the input-validation scope (see BLOCKED_PAYLOADS). Linear on bounded input. */
function isBlockedPayload(value) {
  const s = typeof value === 'string' ? value.slice(0, MAX_VALUE_CHARS) : '';
  if (BLOCKED_PAYLOADS.some(re => re.test(s))) return true;
  // `DROP/**/TABLE`, `UNION/*x*/SELECT`: inline comments between the keywords do not change what they mean.
  const plain = s.replace(/\/\*[^*]{0,50}\*+\//g, ' ');
  return plain !== s && BLOCKED_PAYLOADS.some(re => re.test(plain));
}

/** `{{name}}` in a value would be read as a variable by the runner (and a model could use it to pull a real value in). */
function hasVariableSyntax(value) { return typeof value === 'string' && value.includes('{{'); }

function clip(v, max) {
  const s = v === undefined || v === null ? '' : String(v);
  return s.length > max ? s.slice(0, max) : s;
}
// Control characters other than tab never belong in a name, a label or a constraint.
const oneLine = (v, max) => clip(String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim(), max);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const intIn = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : undefined);

function bad(message) { return Object.assign(new Error(message), { code: 'BAD_REQUEST' }); }

function cleanText(text, { redactSecrets, secretValues }) {
  let s = text;
  if (redactSecrets) s = scrubTokenPatterns(s);
  return scrubSecretValues(s, secretValues);
}

/**
 * Normalise what the client sent into what leaves. Pure; the preview uses the same function.
 * @returns {{ fields: object[], categories: string[], count: number, okStatus: number, invalidStatus: number,
 *   constraints: string, shapeOnly: boolean, droppedFields: number }}
 */
function prepareDataGenInput(input) {
  const shapeOnly = input.sendResponseBodies === false;
  const opts = { redactSecrets: input.redactSecrets !== false, secretValues: input.secretValues };
  const seen = new Set();
  const fields = [];
  let droppedFields = 0;
  for (const f of Array.isArray(input.fields) ? input.fields : []) {
    if (!isObj(f) || typeof f.name !== 'string' || !FIELD_NAME_RE.test(f.name) || RESERVED_NAMES.has(f.name) || seen.has(f.name)) { droppedFields++; continue; }
    // A name that is (or contains) a secret value is not a name.
    if (cleanText(f.name, opts) !== f.name) { droppedFields++; continue; }
    if (fields.length >= MAX_FIELDS) { droppedFields++; continue; }
    seen.add(f.name);
    const out = { name: f.name, type: FIELD_TYPES.includes(f.type) ? f.type : 'unknown' };
    if (f.required === true) out.required = true;
    const minLength = intIn(f.minLength, 0, 1e6); if (minLength !== undefined) out.minLength = minLength;
    const maxLength = intIn(f.maxLength, 0, 1e6); if (maxLength !== undefined) out.maxLength = maxLength;
    const min = finite(f.min); if (min !== undefined) out.min = min;
    const max = finite(f.max); if (max !== undefined) out.max = max;
    if (!shapeOnly && Array.isArray(f.enum)) {
      const en = f.enum.filter(v => typeof v === 'string' && v).slice(0, MAX_ENUM).map(v => cleanText(oneLine(v, MAX_ENUM_CHARS), opts));
      if (en.length) out.enum = en;
    }
    fields.push(out);
  }
  const categories = CATEGORIES.filter(c => Array.isArray(input.categories) && input.categories.includes(c));
  const requested = Math.floor(Number(input.count));
  const count = Number.isFinite(requested) ? Math.min(MAX_ROWS, Math.max(1, requested)) : 20;
  const okStatus = intIn(input.okStatus, 100, 599) ?? 200;
  const invalidStatus = intIn(input.invalidStatus, 100, 599) ?? 400;
  const constraints = shapeOnly || typeof input.constraints !== 'string' ? '' : cleanText(oneLine(stripDelimiters(input.constraints), MAX_CONSTRAINT_CHARS), opts);
  return { fields, categories, count, okStatus, invalidStatus, constraints, shapeOnly, droppedFields };
}

/** Sections for the preview dialog, built from the very same data. */
function describeDataGen(input) {
  const d = prepareDataGenInput(input);
  const mode = d.shapeOnly
    ? 'Shape only: only the names, types and numeric or length limits of the fields leave. Allowed values and your free sentence are withheld.'
    : 'Only the names, types and constraints of the fields, the categories and your optional sentence leave. No request body, header or variable value is sent.';
  return [
    { label: 'Mode', text: mode, truncated: false },
    { label: 'Fields (as sent)', text: JSON.stringify(d.fields, null, 1), truncated: d.droppedFields > 0 },
    { label: 'Request', text: JSON.stringify({ categories: d.categories, rows: d.count, expectedStatusWhenAccepted: d.okStatus, expectedStatusWhenRejected: d.invalidStatus, ...(d.constraints ? { note: d.constraints } : {}) }, null, 1), truncated: false },
  ];
}

/**
 * Output tokens one row costs. A row is JSON ({case, category, expected_status, values:[{name, value}...]}),
 * whose punctuation is token-heavy, and unicode or long payload values cost more than ASCII: this is a generous
 * estimate, because an answer cut at the cap is unusable (the JSON is not closed).
 */
function rowTokens(fieldCount) { return 40 + 24 * fieldCount; }

/**
 * Rows that fit the output budget: the model has to write them all within one answer.
 * @returns {{ rows: number, limited: boolean }}
 */
function rowBudget(count, fieldCount, maxContextTokens, promptTokens) {
  const room = Math.min(OUTPUT_CAP_TOKENS, Math.floor(maxContextTokens * 0.5), maxContextTokens - promptTokens) - BASE_OUTPUT_TOKENS;
  const fit = Math.max(0, Math.floor(room / rowTokens(fieldCount)));
  return { rows: Math.min(count, fit), limited: fit < count };
}

function defaultStatus(category, d) {
  return category === 'valid' || category === 'unicode' ? d.okStatus : d.invalidStatus;
}

/**
 * Rebuild the rows from the model's answer. Nothing is trusted: columns, labels, values, statuses and the
 * number of rows are all normalised here.
 * @returns {{ rows: object[], columns: string[], dropped: number, blocked: number }}
 */
function sanitizeRows(data, prepared, { redactSecrets = true, secretValues, max = MAX_ROWS } = {}) {
  const names = prepared.fields.map(f => f.name);
  const nameSet = new Set(names);
  const wanted = new Set(prepared.categories);
  const rows = [];
  const seenRows = new Set();
  let dropped = 0;
  let blocked = 0;
  const cap = Math.min(max, MAX_ROWS);
  for (const r of Array.isArray(isObj(data) ? data.rows : undefined) ? data.rows : []) {
    if (rows.length >= cap) { dropped++; continue; }
    if (!isObj(r) || !CATEGORIES.includes(r.category) || (wanted.size && !wanted.has(r.category))) { dropped++; continue; }
    const values = {};
    const given = new Set();
    for (const v of Array.isArray(r.values) ? r.values : []) {
      if (!isObj(v) || typeof v.name !== 'string' || !nameSet.has(v.name) || given.has(v.name) || typeof v.value !== 'string') continue;
      given.add(v.name);
      let value = clip(v.value, MAX_VALUE_CHARS).replace(/\u0000/g, '');
      value = cleanText(value, { redactSecrets, secretValues });
      Object.defineProperty(values, v.name, { value, enumerable: true, writable: true, configurable: true });
    }
    // A row that does not give a value for every column would shift the CSV: it is dropped, not padded.
    if (given.size < names.length) { dropped++; continue; }
    if (Object.values(values).some(hasVariableSyntax)) { dropped++; continue; }
    if (Object.values(values).some(isBlockedPayload)) { blocked++; continue; }
    const key = names.map(n => values[n]).join('\u0001');
    if (seenRows.has(key)) { dropped++; continue; }
    seenRows.add(key);
    const label = cleanText(oneLine(neutralizeAiText(typeof r.case === 'string' ? r.case : ''), MAX_CASE_CHARS), { redactSecrets, secretValues });
    rows.push({
      case: label || `${r.category} ${rows.length + 1}`,
      category: r.category,
      expected_status: intIn(r.expected_status, 100, 599) ?? defaultStatus(r.category, prepared),
      values,
    });
  }
  return { rows, columns: names, dropped, blocked };
}

function buildPrompt(prepared, language) {
  const data = JSON.stringify({
    fields: prepared.fields,
    categories: prepared.categories,
    rows: prepared.count,
    expectedStatusWhenAccepted: prepared.okStatus,
    expectedStatusWhenRejected: prepared.invalidStatus,
  }, null, 1);
  return getPrompt('dataGen', { language, data, instruction: prepared.constraints });
}

/**
 * @param {{ provider: { complete: Function }, fields: object[], categories: string[], count?: number, okStatus?: number,
 *   invalidStatus?: number, constraints?: string, maxContextTokens?: number, redactSecrets?: boolean,
 *   sendResponseBodies?: boolean, secretValues?: string[], language?: string, signal?: AbortSignal }} input
 */
async function generateData(input) {
  const { provider, language, signal, secretValues } = input;
  const prepared = prepareDataGenInput(input);
  if (!prepared.fields.length) throw bad('fields must list at least one valid variable name');
  if (!prepared.categories.length) throw bad('categories must name at least one of: ' + CATEGORIES.join(', '));
  const maxContextTokens = input.maxContextTokens > 0 ? input.maxContextTokens : 8000;
  const prompt = buildPrompt(prepared, language);
  const promptTokens = estimateTokens(prompt.system) + estimateTokens(prompt.user);
  if (promptTokens + BASE_OUTPUT_TOKENS + rowTokens(prepared.fields.length) > maxContextTokens) {
    throw new AiError('TOO_LARGE', 'The fields are too large for the configured context limit');
  }
  const budget = rowBudget(prepared.count, prepared.fields.length, maxContextTokens, promptTokens);
  if (budget.rows < 1) throw new AiError('TOO_LARGE', 'The configured context limit leaves no room for the answer');
  // An answer cut at the output cap cannot be parsed. Retry with half the rows (twice at most) instead of failing:
  // the estimate is only an estimate, and a model that writes longer rows than expected still gets a usable run.
  let rows = budget.rows;
  let r;
  for (let attempt = 0; ; attempt++) {
    const asked = { ...prepared, count: rows };
    const finalPrompt = buildPrompt(asked, language);
    const maxTokens = Math.min(OUTPUT_CAP_TOKENS, BASE_OUTPUT_TOKENS + rows * rowTokens(prepared.fields.length));
    try {
      r = await provider.complete({ system: finalPrompt.system, messages: [{ role: 'user', content: finalPrompt.user }], schema: 'dataGen', signal, maxTokens });
      break;
    } catch (err) {
      if (!(err && err.truncated)) throw err;
      if (attempt >= 2 || rows <= 1) {
        throw new AiError('INVALID_OUTPUT', `The model's answer was cut off, even with ${rows} row${rows === 1 ? '' : 's'}. Ask for fewer rows or fewer columns, or use the local generator (no limit).`, { truncated: true });
      }
      rows = Math.max(1, Math.floor(rows / 2));
    }
  }
  budget.rows = Math.min(budget.rows, rows);
  budget.limited = budget.limited || rows < prepared.count;
  const out = sanitizeRows(r.data, prepared, { redactSecrets: input.redactSecrets !== false, secretValues, max: budget.rows });
  if (!out.rows.length) throw new AiError('INVALID_OUTPUT', 'The model returned no usable row');
  const warnings = [];
  if (budget.limited) warnings.push(`Limited to ${budget.rows} row${budget.rows === 1 ? '' : 's'} by the context limit or the size of the model's answer (${prepared.count} requested). The local generator has no such limit.`);
  if (out.blocked) warnings.push(`${out.blocked} row${out.blocked === 1 ? ' was' : 's were'} discarded: the payload was outside input validation.`);
  if (prepared.droppedFields) warnings.push(`${prepared.droppedFields} variable${prepared.droppedFields === 1 ? ' was' : 's were'} ignored (invalid name, duplicate or over ${MAX_FIELDS}).`);
  return {
    rows: out.rows, columns: out.columns, requested: prepared.count, returned: out.rows.length, dropped: out.dropped, blocked: out.blocked,
    warnings, shapeOnly: prepared.shapeOnly, usage: r.usage, model: r.model, latencyMs: r.latencyMs,
  };
}

module.exports = { generateData, describeDataGen, prepareDataGenInput, sanitizeRows, isBlockedPayload, rowBudget, MAX_ROWS, MAX_FIELDS, CATEGORIES, FIELD_TYPES };
