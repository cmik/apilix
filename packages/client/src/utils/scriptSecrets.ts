/**
 * Which variables a run keeps out of reach of its scripts: the ones flagged secret, unless the protection is off
 * (Settings > Requests, which wins) or the user allowed this collection. The allowance lives in the app settings,
 * never in the collection, so an imported file cannot grant it to itself.
 */
import type { AppSettings, AppEnvironment } from '../types';

export interface ScriptSecretSources {
  settings?: Pick<AppSettings, 'protectScriptSecrets' | 'scriptSecretsAllowed'>;
  globalVariableMeta?: Record<string, { secret?: boolean }>;
}

export function scriptSecretKeys(sources: ScriptSecretSources, collectionId: string | undefined, environment: AppEnvironment | undefined): string[] {
  const { settings, globalVariableMeta } = sources;
  if (settings?.protectScriptSecrets === false) return [];
  if (collectionId && settings?.scriptSecretsAllowed?.includes(collectionId)) return [];
  const keys = new Set<string>();
  for (const v of environment?.values ?? []) if (v.secret && v.enabled !== false && v.key.trim()) keys.add(v.key.trim());
  for (const [key, meta] of Object.entries(globalVariableMeta ?? {})) if (meta?.secret) keys.add(key.trim());
  return [...keys];
}
