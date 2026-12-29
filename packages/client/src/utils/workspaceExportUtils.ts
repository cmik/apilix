import { readFlows } from '@apilix/core/flow-model';
import type { WorkspaceData, WorkspaceExportPackage, WorkspaceExportVersion } from '../types';
import { sanitizeGlobalMeta } from './globalVariables';

const CURRENT_VERSION: WorkspaceExportVersion = '1';

// The workspace id becomes a folder name on disk: refuse anything that could escape it.
const SAFE_WORKSPACE_ID = /^[A-Za-z0-9_-]{1,128}$/;

// ─── Build ────────────────────────────────────────────────────────────────────

/**
 * Serialise workspace data into a portable export package.
 * The returned object can be passed directly to `downloadJsonFile`.
 */
export function buildWorkspaceExportPackage(
  workspaceName: string,
  workspaceId: string,
  data: WorkspaceData,
): WorkspaceExportPackage {
  return {
    apilixWorkspaceExport: CURRENT_VERSION,
    exportedAt: new Date().toISOString(),
    workspaceName,
    workspaceId,
    data,
  };
}

// ─── Detection ────────────────────────────────────────────────────────────────

/**
 * Returns true when `raw` looks like a `WorkspaceExportPackage`.
 */
export function isWorkspaceExportPackage(raw: unknown): raw is WorkspaceExportPackage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    obj.apilixWorkspaceExport === CURRENT_VERSION &&
    typeof obj.workspaceName === 'string' &&
    typeof obj.workspaceId === 'string' &&
    !!obj.data &&
    typeof obj.data === 'object' &&
    !Array.isArray(obj.data)
  );
}

// ─── Parse / validate ─────────────────────────────────────────────────────────

/**
 * Parse and lightly validate a raw JSON value as a `WorkspaceExportPackage`.
 * Throws with a user-readable message if the value is not a valid package.
 * Missing optional `WorkspaceData` fields are backfilled with safe defaults
 * for supported workspace export packages.
 */
export function parseWorkspaceExportPackage(raw: unknown): WorkspaceExportPackage {
  if (!isWorkspaceExportPackage(raw)) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>;
      if (obj.apilixSyncExport !== undefined) {
        throw new Error('This file is a sync configuration export, not a workspace data export. Use "Import sync config" instead.');
      }
    }
    throw new Error('Not a valid Apilix workspace export file. Make sure you selected a file exported from "Export workspace data".');
  }

  if (!SAFE_WORKSPACE_ID.test(raw.workspaceId)) {
    throw new Error('This workspace export has an invalid workspace ID (only letters, digits, "-" and "_" are allowed).');
  }

  // Backfill any fields added in future WorkspaceData versions.
  // Sanitize Record-typed fields to block prototype-poisoning keys (same
  // pattern used in parseSyncExportPackage).
  const d = raw.data as unknown as Record<string, unknown>;
  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  function sanitizeStringRecord(value: unknown): Record<string, string> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const safe: Record<string, string> = Object.create(null);
    for (const k of Object.keys(value as object)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const v = (value as Record<string, unknown>)[k];
      if (typeof v === 'string') safe[k] = v;
    }
    return safe;
  }

  function sanitizeNestedStringRecord(value: unknown): Record<string, Record<string, string>> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const safe: Record<string, Record<string, string>> = Object.create(null);
    for (const k of Object.keys(value as object)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      safe[k] = sanitizeStringRecord((value as Record<string, unknown>)[k]);
    }
    return safe;
  }

  const data: WorkspaceData = {
    collections: Array.isArray(d.collections) ? d.collections as WorkspaceData['collections'] : [],
    environments: Array.isArray(d.environments) ? d.environments as WorkspaceData['environments'] : [],
    activeEnvironmentId: typeof d.activeEnvironmentId === 'string' ? d.activeEnvironmentId : null,
    databases: Array.isArray(d.databases) ? d.databases as WorkspaceData['databases'] : [],
    activeDatabaseId: typeof d.activeDatabaseId === 'string' ? d.activeDatabaseId : null,
    collectionVariables: sanitizeNestedStringRecord(d.collectionVariables),
    globalVariables: sanitizeStringRecord(d.globalVariables),
    globalVariableMeta: sanitizeGlobalMeta(d.globalVariableMeta),
    cookieJar: (d.cookieJar && typeof d.cookieJar === 'object' && !Array.isArray(d.cookieJar))
      ? d.cookieJar as WorkspaceData['cookieJar']
      : {},
    mockCollections: Array.isArray(d.mockCollections) ? d.mockCollections as WorkspaceData['mockCollections'] : [],
    mockRoutes: Array.isArray(d.mockRoutes) ? d.mockRoutes as WorkspaceData['mockRoutes'] : [],
    mockPort: typeof d.mockPort === 'number' ? d.mockPort : 3002,
    ...(Array.isArray(d.responseSchemas) ? { responseSchemas: d.responseSchemas as WorkspaceData['responseSchemas'] } : {}),
    ...(Array.isArray(d.flows) ? { flows: readFlows(d.flows) } : {}),
  };

  return { ...raw, data };
}
