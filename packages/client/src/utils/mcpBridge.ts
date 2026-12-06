/**
 * Pure helpers of the agent channel (MCP). The MCP server computes changes on a copy of the workspace; the app stays
 * the only writer. Secret values never leave the app: the copy it hands out carries a placeholder, and the placeholder
 * is replaced by the real value again when the changes come back.
 */
import type { RequestTab, WorkspaceData } from '../types';
import { findItemInTree } from './treeHelpers';

export const PLACEHOLDER = '<redacted>';

type Row = Record<string, unknown>;
const isSecretRow = (r: unknown): boolean => !!r && typeof r === 'object' && ((r as Row).secret === true || (r as Row).type === 'secret');
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** A copy of the workspace without any secret value. */
export function redactDoc(data: WorkspaceData): WorkspaceData {
  const doc = clone(data) as unknown as Record<string, any>;
  for (const env of doc.environments ?? []) {
    for (const v of env.values ?? []) if (isSecretRow(v) && v.value) v.value = PLACEHOLDER;
  }
  for (const col of doc.collections ?? []) {
    const secretKeys = new Set<string>();
    for (const v of col.variable ?? []) {
      if (isSecretRow(v)) { secretKeys.add(v.key); if (v.value) v.value = PLACEHOLDER; }
    }
    const vars = col._id ? doc.collectionVariables?.[col._id] : undefined;
    if (vars) for (const k of secretKeys) if (vars[k]) vars[k] = PLACEHOLDER;
  }
  const meta = doc.globalVariableMeta ?? {};
  for (const k of Object.keys(doc.globalVariables ?? {})) if (meta[k]?.secret && doc.globalVariables[k]) doc.globalVariables[k] = PLACEHOLDER;
  return doc as unknown as WorkspaceData;
}

/**
 * Put the real secret values back in a document that came back from the agent. A placeholder with no counterpart
 * in `current` (a variable that did not exist) becomes empty; the agent can never supply a value.
 */
export function restoreSecrets(next: WorkspaceData, current: WorkspaceData): WorkspaceData {
  const doc = clone(next) as unknown as Record<string, any>;
  const cur = current as unknown as Record<string, any>;
  const fix = (value: unknown, real: unknown) => (value === PLACEHOLDER ? (typeof real === 'string' ? real : '') : value);

  for (const env of doc.environments ?? []) {
    const before = (cur.environments ?? []).find((e: Row) => e.id === env.id);
    for (const v of env.values ?? []) {
      const old = (before?.values ?? []).find((o: Row) => o.key === v.key);
      v.value = fix(v.value, old?.value);
    }
  }
  for (const col of doc.collections ?? []) {
    const before = (cur.collections ?? []).find((c: Row) => c._id === col._id);
    for (const v of col.variable ?? []) {
      const old = (before?.variable ?? []).find((o: Row) => o.key === v.key);
      v.value = fix(v.value, old?.value);
    }
    const vars = col._id ? doc.collectionVariables?.[col._id] : undefined;
    if (vars) for (const k of Object.keys(vars)) vars[k] = fix(vars[k], cur.collectionVariables?.[col._id]?.[k]);
  }
  for (const k of Object.keys(doc.globalVariables ?? {})) doc.globalVariables[k] = fix(doc.globalVariables[k], cur.globalVariables?.[k]);
  return doc as unknown as WorkspaceData;
}

/**
 * The secret values of a workspace, by owner, for the MCP server to run requests with. Only what is flagged secret
 * and not empty; the server keeps them in memory and masks them in everything it returns.
 */
export function secretValuesOf(data: WorkspaceData): { environments: Record<string, Record<string, string>>; collections: Record<string, Record<string, string>>; globals: Record<string, string> } {
  const d = data as unknown as Record<string, any>;
  const environments: Record<string, Record<string, string>> = {};
  for (const env of d.environments ?? []) {
    const m: Record<string, string> = {};
    for (const v of env.values ?? []) if (isSecretRow(v) && typeof v.value === 'string' && v.value) m[v.key] = v.value;
    if (Object.keys(m).length) environments[env.id] = m;
  }
  const collections: Record<string, Record<string, string>> = {};
  for (const col of d.collections ?? []) {
    const m: Record<string, string> = {};
    const secretKeys = new Set<string>();
    for (const v of col.variable ?? []) if (isSecretRow(v)) { secretKeys.add(v.key); if (typeof v.value === 'string' && v.value) m[v.key] = v.value; }
    const vars = d.collectionVariables?.[col._id] ?? {};
    for (const k of secretKeys) if (typeof vars[k] === 'string' && vars[k]) m[k] = vars[k];
    if (Object.keys(m).length) collections[col._id] = m;
  }
  const globals: Record<string, string> = {};
  const meta = d.globalVariableMeta ?? {};
  for (const [k, v] of Object.entries(d.globalVariables ?? {})) if (meta[k]?.secret && typeof v === 'string' && v) globals[k] = v;
  return { environments, collections, globals };
}

/** Same fingerprint as the MCP server computes (sha256 of the JSON text, first 16 hex digits). */
export async function revisionOf(redacted: WorkspaceData): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(redacted));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

/**
 * Names of the open tabs with unsaved edits whose request the agent's change would touch (changed, moved away or
 * deleted). Writing over them would silently throw the user's edits away; tabs on other requests are not concerned.
 * `next` must already carry the real secret values (see restoreSecrets) so that only real differences count.
 */
export function dirtyTabConflicts(tabs: RequestTab[], dirtyIds: ReadonlySet<string>, current: WorkspaceData, next: WorkspaceData): string[] {
  const names: string[] = [];
  for (const tab of tabs) {
    if (!dirtyIds.has(tab.id) || !tab.item.id) continue;
    const before = current.collections.find((c) => c._id === tab.collectionId);
    const was = before ? findItemInTree(before.item, tab.item.id) : null;
    if (!was) continue; // a draft that is not in the workspace yet: nothing to overwrite
    const after = next.collections.find((c) => c._id === tab.collectionId);
    const now = after ? findItemInTree(after.item, tab.item.id) : null;
    if (!now || JSON.stringify(now) !== JSON.stringify(was)) names.push(tab.item.name || '(unnamed request)');
  }
  return names;
}
