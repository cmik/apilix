'use strict';

/**
 * Ask the model for assertions on one captured response, then keep only the ones that actually pass.
 *
 * Trust model: the request, the response and the existing tests are untrusted data (wrapUntrusted).
 * What comes back is untrusted too: it is schema-checked, size-bounded, text-neutralised and dry-run
 * in the real script sandbox on the response that inspired it. A suggestion that cannot be validated
 * never reaches the caller. Nothing is applied here.
 */

const { neutralizeAiText } = require('@apilix/core/docs');
const { AiError } = require('./errors');
const { estimateTokens, truncateText, truncateJson } = require('./budget');
const { redactRequest, redactResponse, redactScript, scrubSecretValues, scrubTokenPatterns } = require('./redact');
const { clip, trimHeaders, trimRequest, prepareRequest, prepareResponseHead, prepareExistingTests, shapeOfText, normalizeLatency } = require('./shape');
const { getPrompt } = require('./prompts');
const crypto = require('crypto');
const { dryRunScript } = require('./dry-run');
const { sanitizeAssertion, evaluateAssertions, describeAssertion } = require('@apilix/core/assertions');

const KINDS = ['status', 'header', 'body', 'schema', 'timing', 'capture'];
const DECLARATIVE_KINDS = ['status', 'header', 'body', 'schema', 'timing'];
const CONFIDENCES = ['high', 'medium', 'low'];
const MAX_SUGGESTIONS = 20;
const MAX_TITLE_CHARS = 120;
const MAX_SCRIPT_CHARS = 4000;
const MAX_DISCARDED_REPORTED = 10;
const DRY_RUN_BUDGET_MS = 20000;
const OUTPUT_RESERVE_TOKENS = 3000;
const MAX_EXISTING_TESTS_CHARS = 1500;
const MIN_BODY_TOKENS = 50;

function tryParse(text) {
  try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false }; }
}

/** The text sent for one budget level. Returns the data object and whether the body was cut. */
function buildData({ request, name, response, existingTests, existingAssertions, secretValues, redactSecrets, sendResponseBodies, bodyTokens, includeExisting }) {
  const redReq = redactRequest(request || {}, { secretValues, redactSecrets });
  const redRes = redactResponse(response || {}, { secretValues, redactSecrets });
  const shapeOnly = sendResponseBodies === false;
  // A bare latency number carries no secret, so it does not go through redaction.
  const data = {
    request: prepareRequest(redReq, name, shapeOnly),
    response: prepareResponseHead(redRes, response, shapeOnly),
  };
  let truncated = false;
  const body = typeof redRes.body === 'string' ? redRes.body : '';
  const parsed = tryParse(body);
  if (sendResponseBodies === false) {
    data.response.bodyShape = shapeOfText(body);
    data.response.bodyNote = 'Shape only: types, no values. Assert types and structure, never values.';
  } else if (parsed.ok) {
    const tj = truncateJson(parsed.value, { maxTokens: bodyTokens });
    data.response.body = tj.value;
    truncated = tj.truncated;
    if (truncated) data.response.bodyNote = 'The body is truncated: only assert what is visible.';
  } else if (body) {
    const t = truncateText(body, bodyTokens);
    data.response.body = t.text;
    truncated = t.truncated;
    data.response.bodyNote = 'The body is not JSON.';
  }
  if (includeExisting && existingTests) {
    const redacted = redactSecrets !== false ? redactScript(existingTests) : existingTests;
    Object.assign(data, prepareExistingTests(redacted, shapeOnly, MAX_EXISTING_TESTS_CHARS));
  }
  // Assertions the request already has, as the human descriptions the editor shows. Values are never sent in shape-only mode.
  if (includeExisting && !shapeOnly && existingAssertions && existingAssertions.length > 0) data.existingAssertions = existingAssertions;
  let text = JSON.stringify(data, null, 1);
  if (redactSecrets !== false) text = scrubTokenPatterns(text);
  text = scrubSecretValues(text, secretValues);
  return { text, truncated };
}

/** Largest body that keeps the whole prompt (system + user) inside the budget. */
function fitPrompt(args, language, maxContextTokens, promptName = 'assertSuggest') {
  // Part of the limit is kept for the answer; on a small limit the reserve shrinks instead of failing outright.
  const reserve = Math.min(OUTPUT_RESERVE_TOKENS, Math.floor(maxContextTokens * 0.35));
  let bodyTokens = Math.max(MIN_BODY_TOKENS, maxContextTokens - reserve - 900);
  let includeExisting = true;
  for (let attempt = 0; attempt < 12; attempt++) {
    const built = buildData({ ...args, bodyTokens, includeExisting });
    const prompt = getPrompt(promptName, { language, data: built.text });
    // Cost what is actually sent: system prompt + the user message, delimiters included.
    const cost = estimateTokens(prompt.system) + estimateTokens(prompt.user) + reserve;
    if (cost <= maxContextTokens) return { prompt, truncated: built.truncated, cost };
    if (bodyTokens > MIN_BODY_TOKENS) bodyTokens = Math.max(MIN_BODY_TOKENS, Math.floor(bodyTokens / 2));
    else if (includeExisting) includeExisting = false;
    else break;
  }
  throw new AiError('TOO_LARGE', 'The request and response are too large for the configured context limit');
}

function cleanTitle(v) {
  if (typeof v !== 'string') return '';
  return neutralizeAiText(v).replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS);
}

/** Keep known fields only, enforce enums and bounds, drop duplicates. */
function sanitizeSuggestions(items) {
  const out = [];
  const seen = new Set();
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || typeof it !== 'object') continue;
    const title = cleanTitle(it.title);
    const script = typeof it.script === 'string' ? it.script.trim() : '';
    if (!title || !script || script.length > MAX_SCRIPT_CHARS) continue;
    if (!KINDS.includes(it.kind)) continue;
    const key = `${title}\n${script}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      title,
      kind: it.kind,
      script,
      confidence: CONFIDENCES.includes(it.confidence) ? it.confidence : 'low',
      ...(it.volatile === true ? { volatile: true } : {}),
    });
    if (out.length >= MAX_SUGGESTIONS) break;
  }
  return out;
}

/**
 * Keep known fields only, clean each assertion with the same rules the runner applies to a collection, drop duplicates
 * (same human description). Nothing here is executed: an assertion is data.
 */
function sanitizeDeclarative(items) {
  const out = [];
  const seen = new Set();
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || typeof it !== 'object') continue;
    const title = cleanTitle(it.title);
    if (!title || !DECLARATIVE_KINDS.includes(it.kind)) continue;
    const assertion = sanitizeAssertion(it.assertion);
    // a {{variable}} would be resolved on the user's machine, whatever the model meant
    if (!assertion || (typeof assertion.value === 'string' && assertion.value.includes('{{'))) continue;
    // the editor's own id is made on the client
    const { id: _id, ...bare } = assertion;
    const key = describeAssertion(bare);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      title,
      kind: it.kind,
      assertion: bare,
      confidence: CONFIDENCES.includes(it.confidence) ? it.confidence : 'low',
      ...(it.volatile === true ? { volatile: true } : {}),
    });
    if (out.length >= MAX_SUGGESTIONS) break;
  }
  return out;
}

/** Stable id derived from the script text, so a re-run proposing the same script gets the same id. */
function suggestionId(script, taken) {
  const base = `ai-${crypto.createHash('sha256').update(String(script)).digest('hex').slice(0, 10)}`;
  let id = base;
  for (let n = 2; taken.some(s => s.id === id); n++) id = `${base}-${n}`;
  return id;
}

/**
 * @param {{ provider: { complete: Function }, request?: object, name?: string,
 *   response: { status?: number, statusText?: string, headers?: object, body?: string, responseTime?: number },
 *   existingTests?: string, maxContextTokens?: number, redactSecrets?: boolean, sendResponseBodies?: boolean,
 *   secretValues?: string[], language?: string, signal?: AbortSignal }} input
 */
async function suggestAssertions(input) {
  const { provider, request, name, existingTests, secretValues, language, signal } = input;
  // 'script' (apx.test code, the default) or 'declarative' (assertions the form editor understands, nothing to execute)
  const format = input.format === 'declarative' ? 'declarative' : 'script';
  const declarative = format === 'declarative';
  const existingAssertions = Array.isArray(input.existingAssertions)
    ? input.existingAssertions.filter(x => typeof x === 'string').slice(0, 40).map(x => x.slice(0, 200))
    : [];
  const maxContextTokens = input.maxContextTokens > 0 ? input.maxContextTokens : 8000;
  const redactSecrets = input.redactSecrets !== false;
  const sendResponseBodies = input.sendResponseBodies !== false;
  // One sanitised copy feeds both the prompt and the dry-run, so the model and the validation see the same latency.
  const { responseTime: rawLatency, ...responseRest } = input.response && typeof input.response === 'object' ? input.response : {};
  const latency = normalizeLatency(rawLatency);
  const response = latency === undefined ? responseRest : { ...responseRest, responseTime: latency };

  const { prompt, truncated } = fitPrompt(
    { request, name, response, existingTests, existingAssertions, secretValues, redactSecrets, sendResponseBodies },
    language,
    maxContextTokens,
    declarative ? 'assertSuggestDeclarative' : 'assertSuggest',
  );
  const r = await provider.complete({
    system: prompt.system,
    messages: [{ role: 'user', content: prompt.user }],
    schema: declarative ? 'assertSuggestDeclarative' : 'assertSuggest',
    signal,
    maxTokens: OUTPUT_RESERVE_TOKENS,
  });

  const suggestions = [];
  const discarded = [];
  if (declarative) {
    // An assertion is data: it is checked on the real response with the evaluator the runner uses, in-process.
    for (const c of sanitizeDeclarative(r.data && r.data.suggestions)) {
      if (signal && signal.aborted) throw new AiError('ABORTED', 'The request was cancelled');
      const [verdict] = evaluateAssertions([c.assertion], {
        status: response.status, headers: response.headers, body: response.body, responseTime: response.responseTime,
      });
      if (verdict && verdict.passed) suggestions.push({ id: suggestionId(describeAssertion(c.assertion), suggestions), ...c, executed: true });
      else discarded.push({ title: c.title, reason: cleanTitle((verdict && verdict.error) || 'failed validation') });
    }
  } else {
    const candidates = sanitizeSuggestions(r.data && r.data.suggestions);
    const deadline = Date.now() + DRY_RUN_BUDGET_MS;
    for (const c of candidates) {
      if (signal && signal.aborted) throw new AiError('ABORTED', 'The request was cancelled');
      let verdict;
      if (Date.now() > deadline) verdict = { ok: false, reason: 'validation time budget exhausted' };
      else verdict = await dryRunScript(c.script, { response, mode: 'strict', expects: c.kind === 'capture' ? 'capture' : 'test' });
      if (verdict.ok) suggestions.push({ id: suggestionId(c.script, suggestions), ...c, executed: verdict.executed !== false });
      else discarded.push({ title: c.title, reason: cleanTitle(verdict.reason || 'failed validation') });
    }
  }
  return {
    format,
    suggestions,
    // false = at least one suggestion was only screened and syntax-checked, never run (parse-only mode).
    executed: suggestions.every(s => s.executed),
    discarded: discarded.slice(0, MAX_DISCARDED_REPORTED),
    discardedCount: discarded.length,
    truncated,
    shapeOnly: !sendResponseBodies,
    usage: r.usage,
    model: r.model,
    latencyMs: r.latencyMs,
  };
}

module.exports = { suggestAssertions, normalizeLatency, clip, trimHeaders, trimRequest, sanitizeSuggestions, sanitizeDeclarative, buildData, fitPrompt, KINDS };
