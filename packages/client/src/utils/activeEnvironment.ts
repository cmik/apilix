import type { AppEnvironment } from '../types';

/**
 * The name of the environment with this id, or undefined. Environments of the app are identified by `_id`: the optional
 * `id` of the Postman format is not set on them, so looking it up by `id` never finds anything.
 */
export function environmentName(environments: AppEnvironment[], id: string | null | undefined): string | undefined {
  if (!id) return undefined;
  return environments.find(e => e._id === id)?.name;
}
