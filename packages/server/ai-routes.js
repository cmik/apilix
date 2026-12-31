'use strict';

/**
 * /api/ai/* — AI foundation routes (config, test, preview).
 *
 * Security model:
 *  - loopback clients only: a network-exposed Apilix must not become an open proxy
 *    that spends the user's API key, nor let a third party repoint `baseUrl`;
 *  - config + key live in memory only (pushed by the client via PUT /config);
 *  - the key is never returned, logged, or written to ai-log.jsonl;
 *  - 2 MB body limit (the app-wide 50 MB parser is skipped for this prefix).
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
// @apilix/ai is loaded on first use (a few MB of heap that the server does not need until an AI feature is used).
const ai = new Proxy({}, { get: (_, key) => require('@apilix/ai')[key] });
const { buildDocModel } = require('@apilix/core/docs');

const PROVIDERS = ['anthropic', 'openai-compat', 'azure-openai'];
const AZURE_DEPLOYMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;
const AZURE_API_VERSION_RE = /^\d{4}-\d{2}-\d{2}(-preview)?$/;
const FEATURE_KEYS = ['nlGenerate', 'assertSuggest', 'diagnose', 'scriptAssist', 'docDescribe', 'dataGen', 'smartImport', 'flowAi'];
const DEFAULT_BASES = { anthropic: 'https://api.anthropic.com', 'openai-compat': 'https://api.openai.com/v1' };
const MAX_LOG_ENTRIES = 200;
// Routes that dry-run model-written scripts (child processes): global sliding-window cap on top of the
// one-request-at-a-time lock. 12 per minute is far above human use (one click = one call).
const DEFAULT_SCRIPT_RATE = { max: 12, windowMs: 60 * 1000 };
// A response body above this is not analysed (it would also be dry-run in full).
const MAX_SUGGEST_BODY_CHARS = 900000;

// A same-host reverse proxy makes remote clients look like loopback. Proxies announce
// themselves with these headers (Apilix itself never sits behind one when run locally).
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'via'];

function isLocal(req) {
  const headers = req.headers || {};
  if (PROXY_HEADERS.some(h => headers[h] !== undefined)) return false;
  const addr = req.socket && req.socket.remoteAddress;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function loopbackOnly(req, res, next) {
  if (isLocal(req)) return next();
  return res.status(403).json({ error: 'Forbidden: loopback only', code: 'FORBIDDEN' });
}

// Error handlers must never throw: if the AI library itself cannot be loaded, answer with a plain 500.
function isAiError(err) {
  try { return err instanceof ai.AiError; } catch { return false; }
}

function sendError(res, err) {
  if (isAiError(err)) {
    return res.status(err.status || ai.httpStatusFor(err.code)).json({ error: err.message, code: err.code });
  }
  return res.status(500).json({ error: 'Internal error', code: 'INTERNAL' });
}

function sendAiError(res, code, message) {
  try { return sendError(res, new ai.AiError(code, message)); } catch { return res.status(500).json({ error: 'Internal error', code: 'INTERNAL' }); }
}

function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch { return false; }
}

/** https, or plain http to this machine only (a gateway or a test double). */
function isHttpsOrLoopbackHttp(value) {
  try {
    const u = new URL(value);
    if (u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch { return false; }
}

/**
 * Validate and normalise AiSettings coming from the client.
 * @returns {{ settings?: object, error?: string }}
 */
function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'settings must be an object' };
  if (typeof input.enabled !== 'boolean') return { error: 'settings.enabled must be a boolean' };
  if (!PROVIDERS.includes(input.provider)) return { error: `settings.provider must be one of ${PROVIDERS.join(', ')}` };
  if (typeof input.model !== 'string' || input.model.length > 200) return { error: 'settings.model must be a string (max 200 chars)' };
  let baseUrl;
  if (input.baseUrl !== undefined && input.baseUrl !== null && input.baseUrl !== '') {
    if (typeof input.baseUrl !== 'string' || input.baseUrl.length > 2000 || !isHttpUrl(input.baseUrl)) {
      return { error: 'settings.baseUrl must be an http(s) URL' };
    }
    baseUrl = input.baseUrl.trim();
  }
  let apiVersion;
  if (input.provider === 'azure-openai') {
    // The resource endpoint has no default, and the model is the deployment name, which ends up in the URL path.
    if (!baseUrl || !isHttpsOrLoopbackHttp(baseUrl)) return { error: 'settings.baseUrl must be the https endpoint of your Azure OpenAI resource' };
    if (input.model.trim() !== '' && !AZURE_DEPLOYMENT_RE.test(input.model.trim())) {
      return { error: 'settings.model must be the name of an Azure OpenAI deployment (letters, digits, dot, dash, underscore)' };
    }
    if (input.apiVersion !== undefined && input.apiVersion !== null && input.apiVersion !== '') {
      if (typeof input.apiVersion !== 'string' || !AZURE_API_VERSION_RE.test(input.apiVersion.trim())) {
        return { error: 'settings.apiVersion must look like 2024-10-21 or 2025-03-01-preview' };
      }
      apiVersion = input.apiVersion.trim();
    }
  }
  const max = input.maxContextTokens === undefined ? 8000 : input.maxContextTokens;
  if (!Number.isInteger(max) || max < 500 || max > 200000) return { error: 'settings.maxContextTokens must be an integer between 500 and 200000' };
  const redactSecrets = input.redactSecrets === undefined ? true : input.redactSecrets;
  const sendResponseBodies = input.sendResponseBodies === undefined ? true : input.sendResponseBodies;
  if (typeof redactSecrets !== 'boolean' || typeof sendResponseBodies !== 'boolean') {
    return { error: 'settings.redactSecrets and settings.sendResponseBodies must be booleans' };
  }
  const features = {};
  for (const k of FEATURE_KEYS) features[k] = !!(input.features && input.features[k] === true);
  let outputLanguage;
  if (input.outputLanguage !== undefined && input.outputLanguage !== null && input.outputLanguage !== '') {
    if (!ai.isValidLanguage(input.outputLanguage)) return { error: 'settings.outputLanguage must be a language name (letters, spaces, parentheses, hyphens; max 40)' };
    outputLanguage = input.outputLanguage;
  }
  return {
    settings: {
      enabled: input.enabled,
      provider: input.provider,
      model: input.model.trim(),
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiVersion ? { apiVersion } : {}),
      maxContextTokens: max,
      redactSecrets,
      sendResponseBodies,
      features,
      ...(outputLanguage ? { outputLanguage } : {}),
    },
  };
}

/**
 * @param {{
 *   getTransport?: (targetUrl: string) => object,
 *   dataDir?: string,
 *   createProviderImpl?: Function,
 *   logger?: { error: Function },
 * }} deps
 */
function createAiRouter(deps = {}) {
  const {
    getTransport = () => ({}),
    dataDir,
    createProviderImpl = (...a) => ai.createProvider(...a),
    logger = console,
    scriptRate = DEFAULT_SCRIPT_RATE,
    now = Date.now,
  } = deps;

  /** @type {{ settings: object, apiKey: string } | null} */
  let config = null;
  const memoryLog = [];
  const busy = new Set();
  const scriptCalls = []; // timestamps of admitted calls on routes that dry-run scripts

  function logCall(entry) {
    const line = { ts: new Date().toISOString(), ...entry };
    memoryLog.push(line);
    if (memoryLog.length > MAX_LOG_ENTRIES) memoryLog.shift();
    if (!dataDir) return;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.appendFileSync(path.join(dataDir, 'ai-log.jsonl'), `${JSON.stringify(line)}\n`);
    } catch { /* logging must never break a request */ }
  }

  const router = express.Router();
  router.use(loopbackOnly);
  router.use(express.json({ limit: '2mb' }));

  router.put('/config', (req, res) => {
    const body = req.body || {};
    const v = validateSettings(body.settings);
    if (v.error) return res.status(400).json({ error: v.error, code: 'BAD_REQUEST' });
    const { apiKey } = body;
    if (apiKey !== undefined && apiKey !== null && (typeof apiKey !== 'string' || apiKey.length > 500)) {
      return res.status(400).json({ error: 'apiKey must be a string (max 500 chars)', code: 'BAD_REQUEST' });
    }
    let key = config ? config.apiKey : '';
    if (typeof apiKey === 'string') key = apiKey.trim();
    else if (apiKey === null) key = '';
    // A stored key must never follow a change of destination.
    if (apiKey === undefined && config) {
      const prev = config.settings;
      if (prev.provider !== v.settings.provider || (prev.baseUrl || '') !== (v.settings.baseUrl || '')) key = '';
    }
    config = { settings: v.settings, apiKey: key };
    return res.json({ ok: true, hasKey: key.length > 0 });
  });

  router.delete('/config', (_req, res) => {
    config = null;
    res.json({ ok: true });
  });

  /** What keeps the AI blocks of flows from calling it, or null. */
  function flowAiProblem() {
    if (!config || !config.settings.enabled) return 'The AI features are off: turn them on in the AI settings';
    if (config.settings.features.flowAi !== true) return 'The AI blocks of flows are off: turn them on in the AI settings';
    if (!config.settings.model) return 'No model is chosen in the AI settings';
    return config.settings.provider !== 'openai-compat' && !config.apiKey ? 'No API key is configured in the AI settings' : null;
  }

  /**
   * One call for an AI block. The settings are read each time: turned off during a run, they stop the next calls.
   * No lock here, the branches of a flow can call together: the run counts its calls itself (MAX_AI_CALLS).
   */
  async function flowCall({ timeoutMs, ...input }) {
    const problem = flowAiProblem();
    if (problem) throw Object.assign(new ai.AiError('DISABLED', problem), { notSent: true });
    const { settings, apiKey } = config;
    try {
      const provider = createConfiguredProvider(settings, apiKey, timeoutMs);
      const r = await ai.runFlowPrompt({ ...input, provider, settings });
      logCall({ feature: 'flowAi', model: r.model, inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens, latencyMs: r.latencyMs, ok: true });
      return r;
    } catch (err) {
      logCall({ feature: 'flowAi', model: settings.model, ok: false, code: isAiError(err) ? err.code : 'INTERNAL' });
      if (isAiError(err)) throw err;
      logger.error('AI block error: INTERNAL');
      throw new Error('the AI could not be called');
    }
  }

  const createConfiguredProvider = (settings, apiKey, timeoutMs) => createProviderImpl(
    { kind: settings.provider, baseUrl: settings.baseUrl, model: settings.model, apiKey, ...(settings.apiVersion ? { apiVersion: settings.apiVersion } : {}), ...(timeoutMs ? { timeoutMs } : {}) },
    getTransport(settings.baseUrl || DEFAULT_BASES[settings.provider]),
  );

  /** What the AI blocks may do in a flow asked by this request: as for the routes, only this machine spends the key. */
  router.flowAi = (req) => (isLocal(req) ? router.scheduledFlowAi() : { aiUnavailable: 'Only the computer that runs the Apilix server can call it' });
  /** The same for a schedule, which this machine allowed to call it. */
  router.scheduledFlowAi = () => {
    const aiUnavailable = flowAiProblem();
    return aiUnavailable ? { aiUnavailable } : { aiFn: flowCall };
  };

  /** What an AI block would send, with the settings of the screen: those of the server are only there once the AI is on. */
  router.previewFlow = (input, settings) => {
    const { schema, ...built } = ai.buildFlowPrompt(input, limitsOf(settings));
    const text = schema ? JSON.stringify(schema, null, 2) : '';
    return { ...built, rules: ai.FLOW_RULES, ...(text ? { schema: text } : {}), estimatedTokens: [ai.FLOW_RULES, built.system, built.prompt, text].reduce((n, t) => n + Math.ceil(t.length / 4), 0) };
  };
  function limitsOf(settings) {
    const base = (config && config.settings) || {};
    const override = settings && typeof settings === 'object' ? settings : {};
    return {
      maxContextTokens: Number.isInteger(override.maxContextTokens) ? override.maxContextTokens : base.maxContextTokens,
      redactSecrets: typeof override.redactSecrets === 'boolean' ? override.redactSecrets : base.redactSecrets,
      sendResponseBodies: typeof override.sendResponseBodies === 'boolean' ? override.sendResponseBodies : base.sendResponseBodies,
    };
  }

  /**
   * Run one AI call under the shared guards: enabled + key, one request at a time,
   * abort on client disconnect, uniform logging and error mapping.
   * `fn({ provider, settings, signal })` returns { body, usage?, model?, latencyMs? }.
   */
  async function runAiCall(req, res, feature, fn, { featureFlag, rateLimited = false } = {}) {
    if (!config || !config.settings.enabled) {
      return sendAiError(res, 'DISABLED', 'AI features are disabled');
    }
    const { settings, apiKey } = config;
    if (featureFlag && settings.features[featureFlag] !== true) {
      return sendAiError(res, 'DISABLED', 'This AI feature is disabled in the AI settings');
    }
    // One in-flight AI call per router. The key must NOT contain anything the caller controls (an
    // x-apilix-client header would let a client open as many parallel calls as it likes); loopbackOnly has
    // already restricted callers to this machine, so there is a single key.
    const lockKey = 'loopback';
    if (busy.has(lockKey)) return res.status(429).json({ error: 'Another AI request is already running', code: 'RATE_LIMIT' });
    if (rateLimited) {
      const t = now();
      while (scriptCalls.length && t - scriptCalls[0] >= scriptRate.windowMs) scriptCalls.shift();
      if (scriptCalls.length >= scriptRate.max) {
        return res.status(429).json({ error: 'Too many AI requests in a short time, wait a moment', code: 'RATE_LIMIT' });
      }
      scriptCalls.push(t);
    }
    busy.add(lockKey);
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    try {
      if (settings.provider !== 'openai-compat' && !apiKey) throw new ai.AiError('NO_PROVIDER', 'No API key is configured');
      const provider = createConfiguredProvider(settings, apiKey);
      const r = await fn({ provider, settings, signal: ac.signal });
      const usage = r.usage || { inputTokens: 0, outputTokens: 0 };
      logCall({ feature, model: r.model || settings.model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, latencyMs: r.latencyMs, ok: true });
      return res.json(r.body);
    } catch (err) {
      const code = isAiError(err) ? err.code : err && err.code === 'BAD_REQUEST' ? 'BAD_REQUEST' : 'INTERNAL';
      logCall({ feature, model: settings.model, ok: false, code });
      if (err && err.code === 'BAD_REQUEST') return res.status(400).json({ error: err.message, code: 'BAD_REQUEST' });
      if (!isAiError(err)) logger.error('AI route error:', code);
      return sendError(res, err);
    } finally {
      busy.delete(lockKey);
    }
  }

  router.post('/test', (req, res) => runAiCall(req, res, 'test', async ({ provider, signal }) => {
    const prompt = ai.getPrompt('connectionTest');
    const r = await provider.complete({
      system: prompt.system,
      messages: [{ role: 'user', content: prompt.user }],
      schema: 'connectionTest',
      signal,
      maxTokens: 64,
    });
    return { body: { ok: true, model: r.model, latencyMs: r.latencyMs }, usage: r.usage, model: r.model, latencyMs: r.latencyMs };
  }));

  router.post('/describe-docs', (req, res) => runAiCall(req, res, 'docDescribe', async ({ provider, settings, signal }) => {
    const { collection, folder, language, secretValues } = req.body || {};
    if (!collection || typeof collection !== 'object' || !collection.info || !Array.isArray(collection.item)) throw bad('collection must contain info and item[]');
    if (folder !== undefined && typeof folder !== 'string') throw bad('folder must be a string');
    if (language !== undefined && language !== null && language !== '' && !ai.isValidLanguage(language)) throw bad('language must be a language name (letters, spaces, parentheses, hyphens; max 40)');
    if (secretValues !== undefined && !Array.isArray(secretValues)) throw bad('secretValues must be an array');
    let model;
    try {
      model = buildDocModel(collection, { folder: folder || undefined, includeCredentials: false, includeExamples: true });
    } catch (e) {
      throw bad(e.message);
    }
    const started = Date.now();
    const r = await ai.describeDocs({
      provider,
      model,
      language: language ? language.trim() : settings.outputLanguage,
      maxContextTokens: settings.maxContextTokens,
      redactSecrets: settings.redactSecrets,
      sendResponseBodies: settings.sendResponseBodies,
      secretValues: (secretValues || []).slice(0, 1000).filter(x => typeof x === 'string'),
      signal,
    });
    return { body: { descriptions: r.descriptions, warnings: r.warnings, requested: r.requested }, usage: r.usage, latencyMs: Date.now() - started };
  }, { featureFlag: 'docDescribe' }));

  const bad = (m) => Object.assign(new Error(m), { code: 'BAD_REQUEST' });
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const checkLanguage = (language) => {
    if (language !== undefined && language !== null && language !== '' && !ai.isValidLanguage(language)) {
      throw bad('language must be a language name (letters, spaces, parentheses, hyphens; max 40)');
    }
  };
  const secretList = (v) => {
    if (v !== undefined && !Array.isArray(v)) throw bad('secretValues must be an array');
    return (v || []).slice(0, 1000).filter(x => typeof x === 'string');
  };

  router.post('/suggest-assertions', (req, res) => runAiCall(req, res, 'assertSuggest', async ({ provider, settings, signal }) => {
    const { request, name, response, existingTests, language, secretValues, format, existingAssertions } = req.body || {};
    if (format !== undefined && format !== 'script' && format !== 'declarative') throw bad('format must be "script" or "declarative"');
    if (existingAssertions !== undefined && (!Array.isArray(existingAssertions) || existingAssertions.length > 100 || existingAssertions.some(x => typeof x !== 'string'))) throw bad('existingAssertions must be a list of at most 100 texts');
    if (!isObj(response) || !Number.isInteger(response.status) || response.status < 100 || response.status > 599) throw bad('response must be an object with an integer status');
    if (response.body !== undefined && typeof response.body !== 'string') throw bad('response.body must be a string');
    if ((response.body || '').length > MAX_SUGGEST_BODY_CHARS) throw bad('response.body is too large to analyse');
    if (response.headers !== undefined && !isObj(response.headers)) throw bad('response.headers must be an object');
    if (request !== undefined && !isObj(request)) throw bad('request must be an object');
    if (name !== undefined && typeof name !== 'string') throw bad('name must be a string');
    if (existingTests !== undefined && typeof existingTests !== 'string') throw bad('existingTests must be a string');
    checkLanguage(language);
    const secrets = secretList(secretValues);
    const r = await ai.suggestAssertions({
      provider,
      request,
      name,
      response,
      existingTests: (existingTests || '').slice(0, 20000),
      format,
      existingAssertions,
      maxContextTokens: settings.maxContextTokens,
      redactSecrets: settings.redactSecrets,
      sendResponseBodies: settings.sendResponseBodies,
      secretValues: secrets,
      language: language ? language.trim() : settings.outputLanguage,
      signal,
    });
    return {
      body: { format: r.format, suggestions: r.suggestions, executed: r.executed, discarded: r.discarded, discardedCount: r.discardedCount, truncated: r.truncated, shapeOnly: r.shapeOnly },
      usage: r.usage, model: r.model, latencyMs: r.latencyMs,
    };
  }, { featureFlag: 'assertSuggest', rateLimited: true }));

  // Explain failed assertions. Feature flag: `diagnose` ("Explain and diagnose failures" in the AI settings).
  // The answer is text for display only: nothing is executed or applied.
  // Not rate limited: no script dry-run runs here, the global lock allows one model call at a time, and the server is loopback-only.
  router.post('/explain-failure', (req, res) => runAiCall(req, res, 'diagnose', async ({ provider, settings, signal }) => {
    const { request, name, response, failures, testScript, variableNames, localDiagnosis, language, secretValues } = req.body || {};
    // Status 0 = the request never got an answer (connection refused, DNS, TLS...).
    if (!isObj(response) || !Number.isInteger(response.status) || response.status < 0 || response.status > 599 || (response.status > 0 && response.status < 100)) throw bad('response must be an object with an integer status');
    if (localDiagnosis !== undefined && !Array.isArray(localDiagnosis)) throw bad('localDiagnosis must be an array');
    if (response.body !== undefined && typeof response.body !== 'string') throw bad('response.body must be a string');
    if ((response.body || '').length > MAX_SUGGEST_BODY_CHARS) throw bad('response.body is too large to analyse');
    if (response.headers !== undefined && !isObj(response.headers)) throw bad('response.headers must be an object');
    if (request !== undefined && !isObj(request)) throw bad('request must be an object');
    if (name !== undefined && typeof name !== 'string') throw bad('name must be a string');
    if (!Array.isArray(failures) || !failures.some(f => isObj(f) && typeof f.name === 'string')) throw bad('failures must list at least one failed assertion');
    if (testScript !== undefined && typeof testScript !== 'string') throw bad('testScript must be a string');
    if (variableNames !== undefined && !Array.isArray(variableNames)) throw bad('variableNames must be an array');
    checkLanguage(language);
    const r = await ai.explainFailure({
      provider,
      request,
      name,
      response,
      failures: failures.slice(0, 50),
      testScript: (testScript || '').slice(0, 20000),
      variableNames: (variableNames || []).slice(0, 500),
      localDiagnosis: (localDiagnosis || []).slice(0, 20),
      maxContextTokens: settings.maxContextTokens,
      redactSecrets: settings.redactSecrets,
      sendResponseBodies: settings.sendResponseBodies,
      secretValues: secretList(secretValues),
      language: language ? language.trim() : settings.outputLanguage,
      signal,
    });
    return {
      body: { summary: r.summary, likelyCauses: r.likelyCauses, suggestedFixes: r.suggestedFixes, truncated: r.truncated, shapeOnly: r.shapeOnly },
      usage: r.usage, model: r.model, latencyMs: r.latencyMs,
    };
  }, { featureFlag: 'diagnose' }));

  // "Summarize this run": aggregated failure groups only (counts, URL templates, statuses, messages, <= 3 examples
  // per group). Feature flag `diagnose`. Text for display only.
  router.post('/summarize-run', (req, res) => runAiCall(req, res, 'diagnose', async ({ provider, settings, signal }) => {
    const { totals, groups, language, secretValues } = req.body || {};
    if (!Array.isArray(groups) || !groups.some(isObj)) throw bad('groups must list at least one failure group');
    if (totals !== undefined && !isObj(totals)) throw bad('totals must be an object');
    checkLanguage(language);
    const r = await ai.summarizeRun({
      provider, totals,
      groups: groups.slice(0, 200),
      maxContextTokens: settings.maxContextTokens,
      redactSecrets: settings.redactSecrets,
      sendResponseBodies: settings.sendResponseBodies,
      secretValues: secretList(secretValues),
      language: language ? language.trim() : settings.outputLanguage,
      signal,
    });
    return {
      body: { summary: r.summary, groups: r.groups, sentGroups: r.sentGroups, omittedGroups: r.omittedGroups, shapeOnly: r.shapeOnly },
      usage: r.usage, model: r.model, latencyMs: r.latencyMs,
    };
  }, { featureFlag: 'diagnose' }));

  // Scripting assistant: generate | explain | fix | convert. Feature flag `scriptAssist`. Rate limited: a proposed
  // script is screened and dry-run in a child process. Nothing is applied or run for the caller.
  router.post('/script-assist', (req, res) => runAiCall(req, res, 'scriptAssist', async ({ provider, settings, signal }) => {
    const { mode, kind, script, instruction, error, variableNames, language, secretValues } = req.body || {};
    if (variableNames !== undefined && !Array.isArray(variableNames)) throw bad('variableNames must be an array');
    checkLanguage(language);
    const started = Date.now();
    const r = await ai.scriptAssist({
      provider, mode, kind, script, instruction, error,
      variableNames: (variableNames || []).slice(0, 500),
      maxContextTokens: settings.maxContextTokens,
      redactSecrets: settings.redactSecrets,
      sendResponseBodies: settings.sendResponseBodies,
      secretValues: secretList(secretValues),
      language: language ? language.trim() : settings.outputLanguage,
      signal,
    });
    return {
      body: {
        mode: r.mode, explanation: r.explanation, script: r.script, deterministic: r.deterministic, usedModel: r.usedModel,
        converted: r.converted, validation: r.validation, maskedInput: r.maskedInput === true, warnings: r.warnings, retried: r.retried,
      },
      usage: r.usage, latencyMs: Date.now() - started,
    };
  }, { featureFlag: 'scriptAssist', rateLimited: true }));

  router.post('/generate-request', (req, res) => runAiCall(req, res, 'nlGenerate', async ({ provider, settings, signal }) => {
    const { instruction, current, neighbors, variables, language, secretValues } = req.body || {};
    if (typeof instruction !== 'string' || !instruction.trim()) throw bad('instruction must be a non-empty string');
    if (instruction.length > 5000) throw bad('instruction is too long');
    if (current !== undefined && !(isObj(current) && isObj(current.request))) throw bad('current must be a request item');
    if (neighbors !== undefined && !Array.isArray(neighbors)) throw bad('neighbors must be an array');
    if (variables !== undefined && !Array.isArray(variables)) throw bad('variables must be an array');
    checkLanguage(language);
    const started = Date.now();
    const r = await ai.generateRequest({
      provider,
      instruction,
      current,
      neighbors: (neighbors || []).filter(n => isObj(n) && isObj(n.request)).slice(0, 10),
      variables: (variables || []).slice(0, 1000).filter(v => isObj(v) && typeof v.name === 'string'),
      maxContextTokens: settings.maxContextTokens,
      redactSecrets: settings.redactSecrets,
      secretValues: secretList(secretValues),
      language: language ? language.trim() : settings.outputLanguage,
      signal,
    });
    return { body: { draft: r.draft, validation: r.validation, warnings: r.warnings, retried: r.retried }, usage: r.usage, latencyMs: Date.now() - started };
  }, { featureFlag: 'nlGenerate', rateLimited: true }));

  // Test data generation (feature flag `dataGen`): field names, types and constraints in, structured rows out.
  // The CSV is built by the client from these rows, never taken from the model. Nothing is applied or run here.
  router.post('/generate-data', (req, res) => runAiCall(req, res, 'dataGen', async ({ provider, settings, signal }) => {
    const { fields, categories, count, okStatus, invalidStatus, constraints, language, secretValues } = req.body || {};
    if (!Array.isArray(fields) || !fields.some(isObj)) throw bad('fields must list at least one variable');
    if (!Array.isArray(categories) || !categories.some(c => typeof c === 'string')) throw bad('categories must be a non-empty array');
    if (count !== undefined && !Number.isInteger(count)) throw bad('count must be an integer');
    if (constraints !== undefined && typeof constraints !== 'string') throw bad('constraints must be a string');
    checkLanguage(language);
    const r = await ai.generateData({
      provider,
      fields: fields.slice(0, 100),
      categories: categories.slice(0, 10),
      count: count === undefined ? undefined : Math.min(Math.max(count, 1), 200),
      okStatus, invalidStatus, constraints,
      maxContextTokens: settings.maxContextTokens,
      redactSecrets: settings.redactSecrets,
      sendResponseBodies: settings.sendResponseBodies,
      secretValues: secretList(secretValues),
      language: language ? language.trim() : settings.outputLanguage,
      signal,
    });
    return {
      body: { rows: r.rows, columns: r.columns, requested: r.requested, returned: r.returned, dropped: r.dropped, blocked: r.blocked, warnings: r.warnings, shapeOnly: r.shapeOnly },
      usage: r.usage, model: r.model, latencyMs: r.latencyMs,
    };
  }, { featureFlag: 'dataGen' }));

  // Smart import (feature flag `smartImport`): one section of documentation in, endpoints out. The client converts
  // them to Postman items and validates them; nothing is applied here.
  router.post('/import-docs', (req, res) => runAiCall(req, res, 'smartImport', async ({ provider, settings, signal }) => {
    const { text, knownEndpoints, language, secretValues } = req.body || {};
    if (typeof text !== 'string' || !text.trim()) throw bad('text must be a non-empty string');
    if (knownEndpoints !== undefined && !Array.isArray(knownEndpoints)) throw bad('knownEndpoints must be an array');
    checkLanguage(language);
    const r = await ai.importDocs({
      provider, text,
      knownEndpoints: (knownEndpoints || []).slice(0, 300),
      maxContextTokens: settings.maxContextTokens,
      redactSecrets: settings.redactSecrets,
      secretValues: secretList(secretValues),
      language: language ? language.trim() : settings.outputLanguage,
      signal,
    });
    return { body: { endpoints: r.endpoints, dropped: r.dropped, duplicates: r.duplicates, duplicateKeys: r.duplicateKeys, warnings: r.warnings }, usage: r.usage, model: r.model, latencyMs: r.latencyMs };
  }, { featureFlag: 'smartImport' }));

  router.post('/preview', (req, res) => {
    const { item, response, variables, secretValues, settings, explain } = req.body || {};
    if ((item !== undefined && (typeof item !== 'object' || item === null))
      || (response !== undefined && (typeof response !== 'object' || response === null))) {
      return res.status(400).json({ error: 'item and response must be objects', code: 'BAD_REQUEST' });
    }
    if ((variables !== undefined && !Array.isArray(variables)) || (secretValues !== undefined && !Array.isArray(secretValues))) {
      return res.status(400).json({ error: 'variables and secretValues must be arrays', code: 'BAD_REQUEST' });
    }
    const merged = limitsOf(settings);
    const variablesMeta = (variables || []).slice(0, 500)
      .filter(v => v && typeof v.name === 'string')
      .map(v => ({ name: v.name.slice(0, 200), scope: typeof v.scope === 'string' ? v.scope.slice(0, 40) : undefined, secret: v.secret === true }));
    const secrets = (secretValues || []).slice(0, 1000).filter(s => typeof s === 'string');
    if (req.body && req.body.dataGen !== undefined) {
      const dg = req.body.dataGen;
      if (!isObj(dg) || !Array.isArray(dg.fields)) return res.status(400).json({ error: 'dataGen must be an object with fields[]', code: 'BAD_REQUEST' });
      const sections = ai.describeDataGen({
        fields: dg.fields.slice(0, 100), categories: Array.isArray(dg.categories) ? dg.categories : [], count: dg.count,
        okStatus: dg.okStatus, invalidStatus: dg.invalidStatus, constraints: dg.constraints,
        secretValues: secrets, redactSecrets: merged.redactSecrets !== false, sendResponseBodies: merged.sendResponseBodies,
      });
      return res.json({ sections, estimatedTokens: sections.reduce((n, sec) => n + Math.ceil(sec.text.length / 4), 0), redactions: 0 });
    }
    if (req.body && req.body.importDocs !== undefined) {
      const id = req.body.importDocs;
      if (!isObj(id) || typeof id.text !== 'string') return res.status(400).json({ error: 'importDocs must be an object with text', code: 'BAD_REQUEST' });
      const sections = ai.describeImportDocs({
        text: id.text, knownEndpoints: Array.isArray(id.knownEndpoints) ? id.knownEndpoints.slice(0, 300) : [],
        secretValues: secrets, redactSecrets: merged.redactSecrets !== false,
      });
      return res.json({ sections, estimatedTokens: sections.reduce((n, sec) => n + Math.ceil(sec.text.length / 4), 0), redactions: 0 });
    }
    if (req.body && req.body.runSummary !== undefined) {
      const rs = req.body.runSummary;
      if (!isObj(rs) || !Array.isArray(rs.groups)) return res.status(400).json({ error: 'runSummary must be an object with groups[]', code: 'BAD_REQUEST' });
      const sections = ai.describeRunSummary({
        totals: rs.totals, groups: rs.groups.slice(0, 200), secretValues: secrets,
        redactSecrets: merged.redactSecrets !== false, sendResponseBodies: merged.sendResponseBodies,
      });
      return res.json({ sections, estimatedTokens: sections.reduce((n, sec) => n + Math.ceil(sec.text.length / 4), 0), redactions: 0 });
    }
    if (req.body && req.body.scriptAssist !== undefined) {
      // Scripting assistant: the sections come from the same code that builds the real payload.
      const sa = req.body.scriptAssist;
      if (!isObj(sa)) return res.status(400).json({ error: 'scriptAssist must be an object', code: 'BAD_REQUEST' });
      try {
        const d = ai.describeScriptAssist({
          mode: sa.mode, kind: sa.kind, script: sa.script, instruction: sa.instruction, error: sa.error,
          variableNames: Array.isArray(sa.variableNames) ? sa.variableNames.slice(0, 500) : [],
          secretValues: secrets,
          redactSecrets: merged.redactSecrets !== false,
          sendResponseBodies: merged.sendResponseBodies,
        });
        return res.json({ sections: d.sections, estimatedTokens: d.sections.reduce((n, sec) => n + Math.ceil(sec.text.length / 4), 0), redactions: 0 });
      } catch (err) {
        if (err && err.code === 'BAD_REQUEST') return res.status(400).json({ error: err.message, code: 'BAD_REQUEST' });
        logger.error('AI preview error:', err && err.name);
        return res.status(500).json({ error: 'Could not build the preview', code: 'INTERNAL' });
      }
    }
    try {
      const preview = ai.buildPreviewContext({ item, response, variablesMeta, secretValues: secrets, settings: merged });
      if (explain && typeof explain === 'object' && Array.isArray(explain.failures)) {
        // Explain failures: also show the failure messages, test script and variable names exactly as they would be sent.
        const extra = ai.describeExplainEvidence({
          request: item && item.request,
          name: item && typeof item.name === 'string' ? item.name : undefined,
          response,
          failures: explain.failures.slice(0, 50),
          testScript: typeof explain.testScript === 'string' ? explain.testScript.slice(0, 20000) : '',
          variableNames: Array.isArray(explain.variableNames) ? explain.variableNames.slice(0, 500) : [],
          localDiagnosis: Array.isArray(explain.localDiagnosis) ? explain.localDiagnosis.slice(0, 20) : undefined,
          secretValues: secrets,
          redactSecrets: merged.redactSecrets,
          sendResponseBodies: merged.sendResponseBodies,
        });
        // The explain sections already show the request and the response status/headers as they are sent
        // (shape-only reduces headers to names) and the test script (or that it is withheld), so the generic
        // versions would be misleading or duplicate it.
        const generic = new Set(['Request', 'Response (status and headers)', 'Test script', 'Existing tests (titles only)']);
        preview.sections = [...extra, ...preview.sections.filter(sec => !generic.has(sec.label))];
        preview.estimatedTokens = preview.sections.reduce((n, sec) => n + Math.ceil(sec.text.length / 4), 0);
      }
      return res.json(preview);
    } catch (err) {
      logger.error('AI preview error:', err && err.name);
      return res.status(500).json({ error: 'Could not build the preview', code: 'INTERNAL' });
    }
  });

  // eslint-disable-next-line no-unused-vars
  router.use((err, _req, res, _next) => {
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'AI request body is too large (limit 2 MB)', code: 'TOO_LARGE' });
    }
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      return res.status(400).json({ error: 'Invalid JSON body', code: 'BAD_REQUEST' });
    }
    logger.error('AI router error:', err && err.name);
    return res.status(500).json({ error: 'Internal error', code: 'INTERNAL' });
  });

  /** Test hooks: never exposes the key. */
  router.getLog = () => [...memoryLog];
  router.hasKey = () => !!(config && config.apiKey);
  return router;
}

/**
 * True for /api/ai and /api/ai/*, case-insensitively: Express routes are
 * case-insensitive, so a case-sensitive check would let /API/AI/* skip the 2 MB parser.
 */
function isAiPath(p) {
  return /^\/api\/ai(\/|$)/i.test(String(p || ''));
}

module.exports = { createAiRouter, isLocal, loopbackOnly, validateSettings, isAiPath };
