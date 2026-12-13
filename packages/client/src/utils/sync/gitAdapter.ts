/**
 * Git Sync Adapter
 *
 * Delegates to the local API server (`server/index.js`) which runs
 * `simple-git` commands server-side. This means no git binary is required
 * in the renderer process, and credentials stay on the server.
 *
 * Required config keys:
 *   remote   — git remote URL (e.g. "https://github.com/user/api-workspace.git")
 *   branch   — branch name, defaults to "main"
 *   username — git username (for HTTPS authentication)
 *   token    — personal access token (stored encrypted)
 *
 * The server stores each workspace in a local git repository at
 * `userData/git-sync/workspaces/{workspaceId}/`, with the workspace data
 * written to `workspace.json` inside that repository directory.
 */

import type { WorkspaceData } from '../../types';
import type { SyncAdapter } from '../syncEngine';
import { getDataDir } from '../storageDriver';
import { apiFetch } from '../serverAuth';
import { throwSyncRequestError } from './errors';
import { syncSignal, handleSyncFetchError, GIT_SYNC_TIMEOUT_MS } from './syncTimeout';

function serverUrl(): string {
  const port = (window as any).electronAPI?.serverPort ?? 3001;
  return `http://localhost:${port}`;
}

export const gitAdapter: SyncAdapter = {
  async push(workspaceId, data, config, options) {
    const dataDir = await getDataDir();
    const res = await apiFetch(`${serverUrl()}/api/sync/git/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId, data, config, dataDir, expectedVersion: options?.expectedVersion }),
      signal: syncSignal(GIT_SYNC_TIMEOUT_MS),
    }).catch(err => handleSyncFetchError(err, 'Git'));
    if (!res.ok) {
      await throwSyncRequestError(res, 'Git push');
    }
  },

  async applyMerged(workspaceId, mergedData, config, expectedVersion) {
    const dataDir = await getDataDir();
    const res = await apiFetch(`${serverUrl()}/api/sync/git/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId, data: mergedData, config, dataDir, expectedVersion }),
      signal: syncSignal(GIT_SYNC_TIMEOUT_MS),
    }).catch(err => handleSyncFetchError(err, 'Git'));
    if (!res.ok) {
      await throwSyncRequestError(res, 'Git apply merged');
    }
  },

  async pull(workspaceId, config) {
    const dataDir = await getDataDir();
    const res = await apiFetch(`${serverUrl()}/api/sync/git/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId, config, dataDir }),
      signal: syncSignal(GIT_SYNC_TIMEOUT_MS),
    }).catch(err => handleSyncFetchError(err, 'Git'));
    if (res.status === 404) return null;
    if (!res.ok) {
      await throwSyncRequestError(res, 'Git pull');
    }
    const body = await res.json() as { data: WorkspaceData };
    return body.data;
  },

  async pullWithMeta(workspaceId, config) {
    const dataDir = await getDataDir();
    const res = await apiFetch(`${serverUrl()}/api/sync/git/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId, config, dataDir }),
      signal: syncSignal(GIT_SYNC_TIMEOUT_MS),
    }).catch(err => handleSyncFetchError(err, 'Git'));
    if (res.status === 404) {
      return { data: null, remoteState: { timestamp: null, version: null } };
    }
    if (!res.ok) {
      await throwSyncRequestError(res, 'Git pull');
    }
    const body = await res.json() as {
      data: WorkspaceData;
      timestamp?: string | null;
      version?: string | null;
    };
    return {
      data: body.data,
      remoteState: {
        timestamp: body.timestamp ?? null,
        version: body.version ?? null,
      },
    };
  },

  async getRemoteTimestamp(workspaceId, config) {
    try {
      const dataDir = await getDataDir();
      const res = await apiFetch(`${serverUrl()}/api/sync/git/timestamp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId, config, dataDir }),
        signal: syncSignal(GIT_SYNC_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const body = await res.json() as { timestamp: string | null };
      return body.timestamp;
    } catch {
      return null;
    }
  },

  async getRemoteState(workspaceId, config) {
    try {
      const dataDir = await getDataDir();
      const res = await apiFetch(`${serverUrl()}/api/sync/git/timestamp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId, config, dataDir }),
        signal: syncSignal(GIT_SYNC_TIMEOUT_MS),
      });
      if (!res.ok) return { timestamp: null, version: null };
      const body = await res.json() as { timestamp: string | null; version?: string | null };
      return {
        timestamp: body.timestamp ?? null,
        version: body.version ?? null,
      };
    } catch {
      return { timestamp: null, version: null };
    }
  },

  async testConnection(_workspaceId, config) {
    try {
      const res = await apiFetch(`${serverUrl()}/api/sync/git/test-connection`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config }),
        signal: syncSignal(GIT_SYNC_TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as Record<string, unknown>;
        return { ok: false, message: String(body.error ?? `Server error ${res.status}`) };
      }
      return res.json() as Promise<{ ok: boolean; message: string }>;
    } catch (err: unknown) {
      return { ok: false, message: (err as Error).message };
    }
  },
};
