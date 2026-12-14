'use strict';

const { AiError } = require('../errors');
const { callWith } = require('./openai-compat');

const DEFAULT_API_VERSION = '2024-10-21';
const DEPLOYMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;
const API_VERSION_RE = /^\d{4}-\d{2}-\d{2}(-preview)?$/;

/**
 * `https://<resource>.openai.azure.com` (a trailing `/` or `/openai` is accepted) and the deployment name
 * give `…/openai/deployments/<deployment>/chat/completions?api-version=…`.
 * The deployment name goes into the path: it is checked, never trusted as typed.
 */
function chatUrl(config) {
  const base = String(config.baseUrl || '').trim().replace(/\/+$/, '').replace(/\/openai$/i, '');
  let parsed;
  try { parsed = new URL(base); } catch { parsed = null; }
  // https only; plain http is accepted for this machine, to try a gateway or a test double.
  const loopback = parsed && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (!parsed || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) || parsed.username || parsed.password) {
    throw new AiError('NO_PROVIDER', 'Azure OpenAI needs the endpoint of your resource, an https URL such as https://my-resource.openai.azure.com');
  }
  if (!DEPLOYMENT_RE.test(String(config.model || ''))) {
    throw new AiError('NO_PROVIDER', 'The model must be the name of an Azure OpenAI deployment (letters, digits, dot, dash, underscore)');
  }
  const version = config.apiVersion || DEFAULT_API_VERSION;
  if (!API_VERSION_RE.test(String(version))) {
    throw new AiError('NO_PROVIDER', 'The API version must look like 2024-10-21 or 2025-03-01-preview');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}/openai/deployments/${encodeURIComponent(config.model)}/chat/completions?api-version=${encodeURIComponent(version)}`;
}

const AZURE_TARGET = {
  url: chatUrl,
  authHeaders: (config) => (config.apiKey ? { 'api-key': config.apiKey } : {}),
  // The deployment is in the URL; the body names no model.
  sendsModel: false,
  completionTokensFirst: () => true,
};

const call = (args) => callWith(AZURE_TARGET, args);

module.exports = { call, chatUrl, DEFAULT_API_VERSION };
