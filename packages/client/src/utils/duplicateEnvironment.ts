import type { AppEnvironment } from '../types';

/** A name that no environment has yet: "Name (Copy)", then "Name (Copy 2)", "Name (Copy 3)"... (case-insensitive). */
export function copyEnvironmentName(environments: AppEnvironment[], name: string): string {
  const taken = new Set(environments.map(e => e.name.trim().toLowerCase()));
  const base = `${name.trim()} (Copy`;
  let candidate = `${base})`;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${base} ${n})`;
  return candidate;
}

/**
 * A copy of an environment with all its variables (value, enabled, type and secret flags kept), a new id and a
 * free name. The copy shares nothing with the source, and the Postman `id` of the source is not carried over.
 */
export function duplicateEnvironment(environments: AppEnvironment[], source: AppEnvironment, newId: string): AppEnvironment {
  const { id: _postmanId, ...rest } = source;
  void _postmanId;
  return {
    ...rest,
    _id: newId,
    name: copyEnvironmentName(environments, source.name),
    values: source.values.map(v => ({ ...v })),
  };
}
