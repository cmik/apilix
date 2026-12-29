import type { AppState, WorkspaceData } from '../types';
import { deepEqual } from './merge/workspaceDiffer';

/**
 * A sync works on the workspace as it was when it started and replaces it at the end. What was saved (or enabled)
 * meanwhile would be lost: the caller stops instead of replacing.
 */
const WATCHED = ['collections', 'environments', 'globalVariables', 'collectionVariables', 'mockRoutes', 'mockCollections', 'responseSchemas', 'flows'] as const;

let latest: AppState | null = null;
/** Called by the store on every render. */
export const noteWorkspaceState = (state: AppState): void => { latest = state; };

export const WORKSPACE_CHANGED = 'You changed this workspace during the sync, so it was not replaced. Sync again.';

export function changedSince(workspaceId: string, data: WorkspaceData): boolean {
  const now = latest;
  if (!now) return false;
  return now.activeWorkspaceId !== workspaceId || WATCHED.some((key) => !deepEqual(now[key], data[key]));
}

export function assertUnchangedSince(workspaceId: string, data: WorkspaceData): void {
  if (changedSince(workspaceId, data)) throw new Error(WORKSPACE_CHANGED);
}
