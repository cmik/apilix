import type { AppState, WorkspaceData } from '../types';
import { deepEqual } from './merge/workspaceDiffer';
import { withLatestTokens } from './oauthTokens';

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
  if (now.activeWorkspaceId !== workspaceId) return true;
  // a request sent meanwhile may have renewed its token: nothing the user changed
  const [collections, started] = withLatestTokens(now.collections, data.collections);
  return !deepEqual(collections, started) || WATCHED.some((key) => key !== 'collections' && !deepEqual(now[key], data[key]));
}

export function assertUnchangedSince(workspaceId: string, data: WorkspaceData): void {
  if (changedSince(workspaceId, data)) throw new Error(WORKSPACE_CHANGED);
}
