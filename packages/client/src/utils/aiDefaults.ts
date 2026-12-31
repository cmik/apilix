import type { AiFeatureKey, AiSettings } from '../types';

export const AI_FEATURE_KEYS: AiFeatureKey[] = [
  'nlGenerate', 'assertSuggest', 'diagnose', 'scriptAssist', 'docDescribe', 'dataGen', 'smartImport', 'flowAi',
];

export const DEFAULT_AI_SETTINGS: AiSettings = {
  enabled: false,
  provider: 'anthropic',
  model: '',
  maxContextTokens: 8000,
  redactSecrets: true,
  sendResponseBodies: true,
  consentGiven: false,
  features: {
    nlGenerate: false,
    assertSuggest: false,
    diagnose: false,
    scriptAssist: false,
    docDescribe: false,
    dataGen: false,
    smartImport: false,
    flowAi: false,
  },
};

export const AI_PROVIDER_DEFAULT_BASE: Record<AiSettings['provider'], string> = {
  anthropic: 'https://api.anthropic.com',
  'openai-compat': 'https://api.openai.com/v1',
  // No public endpoint: every Azure OpenAI resource has its own. Shown only while none is typed.
  'azure-openai': 'your Azure OpenAI resource',
};

/** Trim and drop trailing slashes; returns '' for blank input. */
export function normalizeBaseUrl(input: string | undefined): string {
  return (input ?? '').trim().replace(/\/+$/, '');
}

export function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** https, or plain http to this machine only (a gateway or a test double). */
function isHttpsOrLoopbackHttp(value: string): boolean {
  try {
    const u = new URL(value);
    if (u.username || u.password) return false;
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname));
  } catch {
    return false;
  }
}

/** Returns an error message, or null when the settings can be saved and sent to the server. */
export function validateAiSettings(s: AiSettings): string | null {
  if (s.baseUrl && !isHttpUrl(s.baseUrl)) return 'Base URL must start with http:// or https://';
  if (!Number.isInteger(s.maxContextTokens) || s.maxContextTokens < 500 || s.maxContextTokens > 200000) {
    return 'Max context must be between 500 and 200000 tokens';
  }
  if (s.outputLanguage && !/^[\p{L}\p{M} ()-]{1,40}$/u.test(s.outputLanguage.trim())) {
    return 'Output language must be a language name such as "English" (letters, spaces, parentheses, hyphens; max 40)';
  }
  if (s.provider === 'azure-openai') {
    if (s.enabled && !s.baseUrl) return 'Enter the endpoint of your Azure OpenAI resource, for example https://my-resource.openai.azure.com';
    if (s.baseUrl && isHttpUrl(s.baseUrl) && !isHttpsOrLoopbackHttp(s.baseUrl)) return 'The Azure OpenAI endpoint must start with https://';
    if (s.model.trim() && !/^[A-Za-z0-9._-]{1,128}$/.test(s.model.trim())) return 'The deployment name can only hold letters, digits, dot, dash and underscore';
    if (s.apiVersion && !/^\d{4}-\d{2}-\d{2}(-preview)?$/.test(s.apiVersion.trim())) return 'The API version must look like 2024-10-21 or 2025-03-01-preview';
  }
  if (s.enabled && !s.model.trim()) return s.provider === 'azure-openai' ? 'Enter the name of your deployment to enable AI features' : 'Enter a model name to enable AI features';
  return null;
}

/** Merge persisted/partial settings over the defaults (features merged key by key). */
export function mergeAiSettings(base: AiSettings, patch: Partial<Omit<AiSettings, 'features'>> & { features?: Partial<Record<AiFeatureKey, boolean>> }): AiSettings {
  return { ...base, ...patch, features: { ...base.features, ...(patch.features ?? {}) } };
}

/** Where data would be sent: `provider|normalized base URL` (default base when blank). */
export function aiDestination(s: Pick<AiSettings, 'provider' | 'baseUrl'>): string {
  return `${s.provider}|${normalizeBaseUrl(s.baseUrl) || AI_PROVIDER_DEFAULT_BASE[s.provider]}`;
}

/**
 * Apply a settings patch, keeping consent bound to the destination it was given for.
 * Accepting consent (patch.consentGiven === true) binds it to the resulting destination;
 * if the destination later changes, consent is revoked and AI is switched off until the
 * user consents again. Legacy consent without a recorded destination adopts the current one.
 */
export function applyAiSettingsPatch(base: AiSettings, patch: Parameters<typeof mergeAiSettings>[1]): AiSettings {
  const next = mergeAiSettings(base, patch);
  const dest = aiDestination(next);
  if (patch.consentGiven === true) return { ...next, consentDestination: dest };
  if (next.consentGiven && next.consentDestination === undefined) return { ...next, consentDestination: dest };
  if (next.consentGiven && next.consentDestination !== dest) {
    return { ...next, consentGiven: false, consentDestination: undefined, enabled: false };
  }
  return next;
}
