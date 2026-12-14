'use strict';

const axios = require('axios');
const { fromAxiosError, AiError, providerMessage } = require('../errors');

const DEFAULT_BASE = 'https://api.openai.com/v1';

/** `http://localhost:11434` and `http://localhost:11434/v1` both resolve to …/v1/chat/completions. */
function chatUrl(baseUrl) {
  const base = String(baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  return /\/v\d+$/.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
}

function parseJsonLoose(text) {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(trimmed); } catch { return undefined; }
}

/** api.openai.com (default endpoint) uses `max_completion_tokens`; local servers keep `max_tokens`. */
function usesCompletionTokens(baseUrl) {
  if (!baseUrl) return true;
  try { return new URL(chatUrl(baseUrl)).hostname === 'api.openai.com'; } catch { return false; }
}

// Servers (and models) disagree on the name; remember what worked per destination+model.
const TOKEN_PARAM = new Map();
const tokenKey = (config) => `${String(config.baseUrl || DEFAULT_BASE).replace(/\/+$/, '')}|${config.model}`;

/**
 * What differs between OpenAI-style services: the URL, the credential header, and whether the model goes in
 * the body. Azure OpenAI reuses the rest (body, structured output, token-limit retry, parsing).
 */
const OPENAI_TARGET = {
  url: (config) => chatUrl(config.baseUrl),
  authHeaders: (config) => (config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
  sendsModel: true,
  completionTokensFirst: (config) => usesCompletionTokens(config.baseUrl),
};

function rejectsParam(err, name) {
  const status = err && err.response && err.response.status;
  if (status !== 400 && status !== 422) return false;
  const msg = providerMessage(err.response.data);
  return msg.includes(name) && /unsupported|not supported|unrecognized|unknown|use|invalid/i.test(msg);
}

/** POST with the right output-limit parameter; on a 400 naming it, swaps it and retries once. */
async function postLimited(http, config, transport, body, limit, signal, target) {
  const key = tokenKey(config);
  const first = TOKEN_PARAM.get(key) || (target.completionTokensFirst(config) ? 'max_completion_tokens' : 'max_tokens');
  const other = first === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
  try {
    const res = await post(http, config, transport, { ...body, [first]: limit }, signal, target);
    return res;
  } catch (err) {
    if (!rejectsParam(err, first)) throw err;
    const res = await post(http, config, transport, { ...body, [other]: limit }, signal, target);
    TOKEN_PARAM.set(key, other);
    return res;
  }
}

async function post(http, config, transport, body, signal, target) {
  const headers = { 'content-type': 'application/json', ...target.authHeaders(config) };
  return http.post(target.url(config), body, {
    headers,
    timeout: config.timeoutMs,
    signal,
    // Never follow redirects: the credential header would be replayed to another host.
    maxRedirects: 0,
    httpAgent: transport.httpAgent,
    httpsAgent: transport.httpsAgent,
    ...(transport.proxy !== undefined ? { proxy: transport.proxy } : {}),
  });
}

/**
 * One chat-completions call. Asks for `response_format: json_schema`; when the
 * server rejects it (older Ollama / LM Studio answer 400) it asks again with the
 * schema spelled out in the prompt. Output is validated by the caller.
 */
async function callWith(target, { config, transport = {}, system, messages, schema, schemaName = 'respond', signal, maxTokens }) {
  const http = transport.axiosInstance || axios;
  const limit = maxTokens || 1024;
  const baseBody = target.sendsModel ? { model: config.model } : {};
  const send = (body) => postLimited(http, config, transport, body, limit, signal, target);
  const withSystem = (sys) => (sys ? [{ role: 'system', content: sys }, ...messages] : messages);
  let res;
  try {
    if (schema) {
      try {
        res = await send({
          ...baseBody,
          messages: withSystem(system),
          response_format: { type: 'json_schema', json_schema: { name: schemaName, schema, strict: false } },
        });
      } catch (err) {
        const status = err && err.response && err.response.status;
        if (status !== 400 && status !== 422) throw err;
        const hint = `Reply with a single JSON value matching this JSON schema and nothing else:\n${JSON.stringify(schema)}`;
        res = await send({
          ...baseBody,
          messages: withSystem(system ? `${system}\n\n${hint}` : hint),
        });
      }
    } else {
      res = await send({ ...baseBody, messages: withSystem(system) });
    }
  } catch (err) {
    throw fromAxiosError(err);
  }
  const choice = res.data && Array.isArray(res.data.choices) ? res.data.choices[0] : null;
  const text = choice && choice.message && typeof choice.message.content === 'string' ? choice.message.content : '';
  if (!choice) throw new AiError('NETWORK', 'The AI provider returned an unexpected response');
  const usage = {
    inputTokens: (res.data.usage && res.data.usage.prompt_tokens) || 0,
    outputTokens: (res.data.usage && res.data.usage.completion_tokens) || 0,
  };
  // finish_reason 'length' = the answer hit the output cap. Some local servers send no usage at all.
  const truncated = choice.finish_reason === 'length';
  return schema ? { data: parseJsonLoose(text), text, usage, truncated } : { text, usage, truncated };
}

const call = (args) => callWith(OPENAI_TARGET, args);

module.exports = { call, callWith, chatUrl, parseJsonLoose, usesCompletionTokens };
