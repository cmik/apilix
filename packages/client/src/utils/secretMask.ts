import type { AppEnvironment } from '../types';
import type { GlobalVariableMeta } from '../types';
import { collectGlobalSecretValues } from './globalVariables';

const MIN_SECRET_LEN = 4;
export const SECRET_MASK = '••••••••';

/**
 * Build the set of plaintext secret values that should be redacted in the UI.
 * Only includes enabled rows from the currently active environment.
 */
export function buildSecretSet(
  environments: AppEnvironment[],
  activeEnvironmentId: string | null,
  globalVariables: Record<string, string> = {},
  globalVariableMeta: Record<string, GlobalVariableMeta> = {},
): Set<string> {
  const active = environments.find(e => e._id === activeEnvironmentId);
  const secrets = new Set<string>();
  if (active) {
    for (const v of active.values) {
      if (v.secret && v.enabled !== false && v.value.length >= MIN_SECRET_LEN) {
        secrets.add(v.value);
      }
    }
  }

  const globalSecrets = collectGlobalSecretValues(globalVariables, globalVariableMeta, MIN_SECRET_LEN);
  for (const value of globalSecrets) secrets.add(value);

  return secrets;
}

/**
 * Replace every occurrence of any known secret value in `text` with ••••••••.
 * Uses split/join to avoid regex special-character escaping issues.
 * Returns the original string unchanged when `secrets` is empty.
 */
export function maskSecrets(text: string, secrets: Set<string>): string {
  if (secrets.size === 0) return text;
  let result = text;
  // Sort longest-first so a longer secret is replaced before any shorter prefix
  // it might contain (e.g. "mykey_prod" before "mykey"), preventing partial leaks.
  const sorted = [...secrets].sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    result = result.split(secret).join(SECRET_MASK);
  }
  return result;
}

/** The ways a value can appear in what was sent or received: as written, in JSON, in a URL, in a form. */
export function encodedForms(value: string): string[] {
  const forms = [value, JSON.stringify(value).slice(1, -1), new URLSearchParams([['', value]]).toString().slice(1)];
  try { forms.push(encodeURIComponent(value), encodeURI(value)); } catch { /* lone surrogate: the other forms are enough */ }
  return [...new Set(forms)];
}

/** A copy with every text in it masked. */
export function maskDeep<T>(value: T, secrets: Set<string>, depth = 0): T {
  if (secrets.size === 0 || depth > 20) return value;
  if (typeof value === 'string') return maskSecrets(value, secrets) as T;
  if (Array.isArray(value)) return value.map(v => maskDeep(v, secrets, depth + 1)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, secrets, depth + 1)])) as T;
  return value;
}

/**
 * Secret values from EVERY environment plus globals. Used for AI previews, where a response
 * may have been produced under an environment other than the currently active one.
 */
export function buildAllSecretValues(
  environments: AppEnvironment[],
  globalVariables: Record<string, string> = {},
  globalVariableMeta: Record<string, GlobalVariableMeta> = {},
): Set<string> {
  const secrets = new Set<string>();
  for (const env of environments) {
    for (const v of env.values) {
      if (v.secret && v.enabled !== false && v.value.length >= MIN_SECRET_LEN) secrets.add(v.value);
    }
  }
  for (const value of collectGlobalSecretValues(globalVariables, globalVariableMeta, MIN_SECRET_LEN)) secrets.add(value);
  return secrets;
}
