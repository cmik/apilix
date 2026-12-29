import { workspaceDataFromState } from '../utils/workspaceDataFromState';
import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useApp, generateId } from '../store';
import * as StorageDriver from '../utils/storageDriver';
import { takeLatestTokens, withoutTokens } from '../utils/oauthTokens';
import { allowLog, appendJournal, backupManifest, parseAgentConsole, parseAgentLog, parseHello, setHello } from '../utils/agentSupport';
import { findItemInTree } from '../utils/treeHelpers';
import * as SnapshotEngine from '../utils/snapshotEngine';
import { getEffectiveRoutes } from '../utils/mockRoutes';
import { startMockServer, stopMockServer, readOnlyDatabaseQuery } from '../api';
import { AGENT_QUERY_ENGINES, connectionFingerprint, describeConnection, databaseVariables } from '../utils/mcpDatabase';
import { redactDoc, restoreSecrets, revisionOf, dirtyTabConflicts, secretValuesOf, sensitiveChanges, deletions } from '../utils/mcpBridge';
import type { AppState, Workspace, WorkspaceData } from '../types';
import type { SensitiveChange } from '../utils/mcpBridge';
import { forOldServer, isOldServer, type RightsDoc } from '../utils/agentRights';

/**
 * Agent access: answers the requests that `apilix mcp --app` sends through the app's local channel. The app stays the
 * only writer of its data: the agent works on a copy without secret values and the result is applied here, after an
 * approval when the change is sensitive, and after a snapshot.
 */

type Ask = (request: { tool: string; changes: string[]; sensitive: SensitiveChange[]; removed: string[]; query?: { connection: string; sql: string }; timeoutMs?: unknown }) => Promise<boolean>;

interface AgentAPI {
  mcpGetAccess: () => Promise<{ enabled: boolean }>;
  mcpSetAccess: (enabled: boolean) => Promise<boolean>;
  mcpOnRequest: (cb: (req: { reqId: number; method: string; params: Record<string, any> }) => void) => () => void;
  mcpRespond: (reqId: number, result?: unknown, error?: { code: string; message: string }) => void;
  mcpOnState: (cb: (s: { enabled: boolean }) => void) => () => void;
}
const api = (): AgentAPI | null => (window as unknown as { electronAPI?: AgentAPI }).electronAPI?.mcpGetAccess ? (window as unknown as { electronAPI: AgentAPI }).electronAPI : null;

class BridgeError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

/** Whether agent access is on, and a way to change it (null when the app has no channel: web mode). */
export function useAgentAccess(): { available: boolean; enabled: boolean; known: boolean; setEnabled: (v: boolean) => Promise<void> } {
  const [enabled, setOn] = useState(false);
  const [known, setKnown] = useState(false); // false until the app has answered: "off" is not yet "known to be off"
  const available = !!api();
  useEffect(() => {
    const a = api();
    if (!a) return undefined;
    let pushed = false; // a state event is newer than the answer to the first question
    a.mcpGetAccess().then((s) => { if (!pushed) setOn(s.enabled); setKnown(true); }).catch(() => setKnown(true));
    return a.mcpOnState((s) => { pushed = true; setOn(s.enabled); setKnown(true); });
  }, []);
  const setEnabled = useCallback(async (v: boolean) => { const a = api(); if (a) setOn(await a.mcpSetAccess(v)); }, []);
  return { available, enabled, known, setEnabled };
}

const COLORS = ['#f97316', '#3b82f6', '#22c55e', '#a855f7', '#ef4444', '#eab308', '#14b8a6', '#ec4899'];
const emptyData = (): WorkspaceData => ({
  collections: [], environments: [], activeEnvironmentId: null, databases: [], collectionVariables: {}, globalVariables: {}, globalVariableMeta: {},
  cookieJar: {}, mockCollections: [], mockRoutes: [], mockPort: 3002, responseSchemas: [], flows: [],
} as unknown as WorkspaceData);

const cleanName = (v: unknown): string => {
  const n = typeof v === 'string' ? v.trim() : '';
  if (!n || n.length > 60) throw new BridgeError('EBADREQUEST', 'Invalid workspace name');
  return n;
};

/** Workspace-level operations: the list of workspaces and their files, never the content of the open one (see apply). */
async function runWorkspaceOp(op: string, p: Record<string, any>, getState: () => AppState, dispatch: (a: any) => void, onDeleted: (d: Trashed) => void, ask: Ask): Promise<unknown> {
  let s = getState();
  if (op === 'delete' && s.settings.agentSkipDeleteConfirm !== true) {
    const target = s.workspaces.find((w) => w.id === p.id);
    if (target && target.id !== s.activeWorkspaceId && s.workspaces.length > 1) {
      const content = await StorageDriver.readWorkspace(target.id);
      const removed = [`Workspace "${target.name}" (${content?.collections?.length ?? 0} collection(s), ${content?.environments?.length ?? 0} environment(s))`];
      if (!(await ask({ tool: String(p.tool || 'delete_workspace'), changes: [], sensitive: [], removed }))) {
        throw new BridgeError('EREJECTED', 'The user refused (or did not answer) the confirmation of this deletion. Nothing was deleted.');
      }
      s = getState(); // the user may have switched or changed the list while the window was open
    }
  }
  const find = (id: unknown) => s.workspaces.find((w) => w.id === id);
  // a copy of the workspace list before anything changes it (the deleted workspace's data has its own copy below)
  await backupManifest({ workspaces: s.workspaces, activeWorkspaceId: s.activeWorkspaceId });
  if (op === 'create') {
    const ws: Workspace = { id: generateId(), name: cleanName(p.name), color: COLORS[s.workspaces.length % COLORS.length], createdAt: new Date().toISOString(), type: 'local' };
    await StorageDriver.writeWorkspace(ws.id, emptyData());
    dispatch({ type: 'ADD_WORKSPACE_ENTRY', payload: ws });
    await StorageDriver.writeManifest({ workspaces: [...s.workspaces, ws], activeWorkspaceId: s.activeWorkspaceId });
    return { id: ws.id, name: ws.name };
  }
  const src = find(p.id);
  if (!src) throw new BridgeError('ENOTFOUND', 'Unknown workspace');
  if (op === 'rename') {
    const name = cleanName(p.name);
    dispatch({ type: 'RENAME_WORKSPACE', payload: { id: src.id, name } });
    await StorageDriver.writeManifest({ workspaces: s.workspaces.map((w) => (w.id === src.id ? { ...w, name } : w)), activeWorkspaceId: s.activeWorkspaceId });
    return { id: src.id, name };
  }
  if (op === 'duplicate') {
    const name = cleanName(p.name);
    // Secrets are copied inside the app, as stored: the agent never sees them. Sync settings are not copied.
    const data = src.id === s.activeWorkspaceId ? dataOf(s) : (await StorageDriver.readWorkspace(src.id)) ?? emptyData();
    const ws: Workspace = { ...src, id: generateId(), name, createdAt: new Date().toISOString(), type: 'local' };
    await StorageDriver.writeWorkspace(ws.id, JSON.parse(JSON.stringify(data)) as WorkspaceData);
    dispatch({ type: 'ADD_WORKSPACE_ENTRY', payload: ws });
    await StorageDriver.writeManifest({ workspaces: [...s.workspaces, ws], activeWorkspaceId: s.activeWorkspaceId });
    return { id: ws.id, name };
  }
  // delete
  if (src.id === s.activeWorkspaceId) throw new BridgeError('EREFUSED', 'This workspace is open in the app: switch to another one first.');
  if (s.workspaces.length <= 1) throw new BridgeError('EREFUSED', 'The last workspace cannot be deleted.');
  const data = (await StorageDriver.readWorkspace(src.id)) ?? emptyData(); // never saved: nothing to keep but the entry
  const api = (window as unknown as { electronAPI?: { getDataDir: () => Promise<string>; writeJsonFile: (f: string, d: unknown) => Promise<void> } }).electronAPI;
  if (!api) throw new BridgeError('EFAILED', 'Cannot keep a copy of this workspace first, so it was not deleted.');
  try { // kept in the app data folder so a deletion can be taken back (the banner offers it, and by hand)
    const dir = await api.getDataDir();
    await api.writeJsonFile(`${dir}/workspaces-trash/${src.id}-${Date.now()}.json`, { workspace: src, data: await StorageDriver.encryptWorkspaceSecrets(data) });
  } catch {
    throw new BridgeError('EFAILED', 'Cannot keep a copy of this workspace first, so it was not deleted.');
  }
  await StorageDriver.deleteWorkspace(src.id);
  onDeleted({ workspace: src, data });
  dispatch({ type: 'DELETE_WORKSPACE', payload: { id: src.id, fallbackId: s.activeWorkspaceId } });
  await StorageDriver.writeManifest({ workspaces: s.workspaces.filter((w) => w.id !== src.id), activeWorkspaceId: s.activeWorkspaceId });
  return { deleted: true };
}

const dataOf = (s: AppState): WorkspaceData => workspaceDataFromState(s, s.collections);

interface Pending { tool: string; changes: string[]; sensitive: SensitiveChange[]; removed: string[]; query?: { connection: string; sql: string }; decide: (ok: boolean) => void; deadline: number }
/** A request sent meanwhile may have renewed its OAuth token: nobody changed the workspace. */
const revisionWithoutTokens = (doc: WorkspaceData) => revisionOf({ ...doc, collections: withoutTokens(doc.collections) });
/** The tokens obtained since the document was read, or since the change that is undone, are kept. */
const keepTokens = (doc: WorkspaceData, s: AppState): WorkspaceData =>
  (Array.isArray(doc.collections) ? { ...doc, collections: takeLatestTokens(doc.collections, s.collections) } : doc);

interface Undo { n: number; tool: string; data: WorkspaceData; workspaceId: string; afterRev?: string }
interface Trashed { workspace: Workspace; data: WorkspaceData }

/** The workspace without what changes by itself (cookies), to tell whether anything else moved since the agent's change. */
const stableRevision = (s: AppState) => revisionWithoutTokens(redactDoc({ ...dataOf(s), cookieJar: {}, activeDatabaseId: null, activeEnvironmentId: null }));

export default function McpBridge({ dirtyIds }: { dirtyIds: ReadonlySet<string> }) {
  const { state, dispatch } = useApp();
  const agent = useAgentAccess();
  const stateRef = useRef(state);
  stateRef.current = state;
  const dirtyRef = useRef(dirtyIds);
  dirtyRef.current = dirtyIds;
  const [pending, setPending] = useState<Pending | null>(null);
  const [undo, setUndo] = useState<Undo | null>(null);
  const undoSeq = useRef(0);
  const [undoStale, setUndoStale] = useState(false);
  const [trashed, setTrashed] = useState<Trashed | null>(null);
  const [left, setLeft] = useState(0);

  const approvedQueries = useRef(new Set<string>()); // connections the user accepted a query on, until the app is closed
  const asking = useRef(false);
  /** Opens the approval window and waits for the answer; refused after the timeout, or while another one is open. */
  const ask = useCallback<Ask>(async ({ tool, changes, sensitive, removed, query, timeoutMs }) => {
    if (asking.current) throw new BridgeError('ECONFLICT', 'Another change is already waiting for the user: retry once it is answered.');
    asking.current = true;
    const timeout = Math.min(Math.max(Number(timeoutMs) || 120000, 5000), 120000);
    try {
      return await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => { setPending(null); resolve(false); }, timeout);
        setLeft(Math.round(timeout / 1000));
        setPending({ tool, changes, sensitive, removed, query, deadline: Date.now() + timeout, decide: (v) => { clearTimeout(timer); setPending(null); resolve(v); } });
      });
    } finally { asking.current = false; }
  }, []);

  const handleWorkspaceOp = (op: string, p: Record<string, any>) => runWorkspaceOp(op, p, () => stateRef.current, dispatch, setTrashed, ask);

  const handleInner = useCallback(async (method: string, p: Record<string, any>): Promise<unknown> => {
    const s = stateRef.current;
    if (method === 'agent.hello') { setHello(parseHello(p)); return { ok: true }; }
    if (method === 'agent.log') {
      const entry = parseAgentLog(p);
      if (!entry || !allowLog()) return { ok: false };
      const workspaceId = s.workspaces.find((w) => w.id === p.workspaceId)?.id;
      void appendJournal({ ...entry, workspaceId }); // the journal keeps no URL, header, body or log line
      // the console shows the runs of the workspace open now (it is cleared when another one opens): newest on top
      if (workspaceId && workspaceId === s.activeWorkspaceId) for (const c of parseAgentConsole(p).reverse()) dispatch({ type: 'ADD_CONSOLE_LOG', payload: c });
      // a single request the agent sent also shows in the history; the URL comes from our own copy, not from the log
      const run = entry.tool === 'run_request' && workspaceId === s.activeWorkspaceId ? entry.runs?.[0] : undefined;
      const items = run?.collectionId ? s.collections.find((c) => c._id === run.collectionId)?.item : undefined;
      const item = items && run?.itemId ? findItemInTree(items, run.itemId) : null;
      if (run && item?.request) {
        const url = item.request.url;
        dispatch({
          type: 'ADD_REQUEST_HISTORY',
          payload: {
            id: Date.now().toString(36) + Math.random().toString(36).slice(2),
            timestamp: Date.now(),
            method: run.method,
            url: typeof url === 'string' ? url : url?.raw ?? '',
            collectionId: run.collectionId!,
            itemId: run.itemId!,
            requestSnapshot: item,
            statusCode: run.status,
            statusText: '',
            responseTime: run.durationMs,
            error: run.error ? 'Request failed' : null,
            source: 'agent',
          },
        });
      }
      return { ok: true };
    }
    if (method === 'agent.rights') {
      // the server says which features it knows: one that does not know the flows would refuse the whole document
      // the rights of the server when the user manages them here (Settings > Agent); read again before each call
      const doc = (s.settings.agentRights ?? null) as RightsDoc | null;
      return { managed: s.settings.agentRightsManaged === true, doc: doc && isOldServer(p) ? forOldServer(doc) : doc };
    }
    if (method === 'history.list') {
      // what was sent from the open workspace: no headers, bodies or snapshots of the request
      const limit = Math.min(Math.max(Number(p.limit) || 25, 1), 100);
      return { entries: s.requestHistory.slice(0, limit).map((h) => ({ id: h.id, timestamp: h.timestamp, method: h.method, url: h.url, collectionId: h.collectionId, itemId: h.itemId, statusCode: h.statusCode, responseTime: h.responseTime, error: h.error })) };
    }
    if (method === 'workspace.list') return s.workspaces.map((w) => ({ id: w.id, name: w.name, active: w.id === s.activeWorkspaceId }));
    if (method.startsWith('workspace.') && ['create', 'rename', 'duplicate', 'delete'].includes(method.slice(10))) return handleWorkspaceOp(method.slice(10), p);
    if (method === 'database.query') {
      if (typeof p.workspaceId !== 'string' || p.workspaceId !== s.activeWorkspaceId) throw new BridgeError('ENOTACTIVE', 'Queries run on the workspace open in the app: switch to it first.');
      const find = (st: AppState) => (st.databases ?? []).find((c) => c._id === p.connectionId);
      const conn = find(s);
      if (!conn) throw new BridgeError('EBADREQUEST', 'No such database connection in this workspace.');
      if (!AGENT_QUERY_ENGINES.includes(conn.type)) throw new BridgeError('EBADREQUEST', `Queries are limited to ${AGENT_QUERY_ENGINES.join(', ')} connections: read-only cannot be enforced on ${conn.type}.`);
      if (typeof p.sql !== 'string' || !p.sql.trim() || p.sql.length > 100000) throw new BridgeError('EBADREQUEST', 'sql must be a non-empty string.');
      const keyOf = (c: typeof conn, st: AppState) => `${s.activeWorkspaceId}|${c._id}|${connectionFingerprint(c, databaseVariables(st))}`;
      const skip = s.settings.agentSkipApproval === true || (s.settings.agentSkipApprovalFor ?? []).includes(s.activeWorkspaceId);
      if (!skip && !approvedQueries.current.has(keyOf(conn, s))) {
        const accepted = await ask({ tool: 'run_database_query', changes: [], sensitive: [], removed: [], query: { connection: describeConnection(conn, databaseVariables(s)), sql: p.sql }, timeoutMs: p.approvalTimeoutMs });
        if (!accepted) throw new BridgeError('EREJECTED', 'The user refused (or did not answer) the first query on this connection. Nothing was run.');
        approvedQueries.current.add(keyOf(conn, s));
      }
      const now = stateRef.current;
      const latest = find(now);
      // the connection may have been edited while the window was open: it is the approved one or nothing runs
      if (!latest || now.activeWorkspaceId !== s.activeWorkspaceId || (!skip && !approvedQueries.current.has(keyOf(latest, now)))) throw new BridgeError('ECONFLICT', 'The connection changed while waiting: ask again.');
      try {
        return await readOnlyDatabaseQuery(latest, databaseVariables(now), p.sql, { maxRows: p.maxRows, timeoutMs: p.timeoutMs });
      } catch (e: any) {
        throw new BridgeError('EFAILED', String(e?.response?.data?.error ?? e?.message ?? 'The query failed').slice(0, 500));
      }
    }
    if (method === 'mock.start' || method === 'mock.stop') {
      // the one mock server of the app serves the open workspace: local only, no network access, never a port below 1024
      if (typeof p.workspaceId !== 'string' || p.workspaceId !== s.activeWorkspaceId) throw new BridgeError('ENOTACTIVE', 'The mock server serves the workspace open in the app: switch to it first.');
      if (method === 'mock.stop') {
        await stopMockServer();
        dispatch({ type: 'SET_MOCK_SERVER_RUNNING', payload: false });
        return { ok: true, running: false };
      }
      const port = p.port === undefined ? (Number.isInteger(s.mockPort) ? s.mockPort : 3002) : p.port;
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new BridgeError('EBADREQUEST', 'The port must be between 1024 and 65535.');
      const routes = getEffectiveRoutes(s.mockRoutes, s.mockCollections);
      try { await startMockServer(port, routes, false); } catch (e: any) { throw new BridgeError('EFAILED', String(e?.response?.data?.error ?? e?.message ?? 'The mock server did not start').slice(0, 300)); }
      dispatch({ type: 'SET_MOCK_PORT', payload: port });
      dispatch({ type: 'SET_MOCK_SERVER_RUNNING', payload: true });
      return { ok: true, running: true, port, routes: routes.filter((r) => r.enabled !== false).length };
    }
    if (method !== 'workspace.read' && method !== 'workspace.apply' && method !== 'workspace.secrets') throw new BridgeError('EBADREQUEST', `Unknown method ${method}`);
    if (typeof p.workspaceId !== 'string' || p.workspaceId !== s.activeWorkspaceId) {
      throw new BridgeError('ENOTACTIVE', 'Only the workspace open in the app can be read or changed through the app: switch to it first.');
    }
    if (method === 'workspace.secrets') {
      // Only for running requests, only when the user allowed it (Settings > Agent). Never part of a read.
      if (s.settings.agentShareSecrets !== true) return { shared: false };
      return { shared: true, ...secretValuesOf(dataOf(s)) };
    }
    const redacted = redactDoc(dataOf(s));
    const revision = await revisionOf(redacted); // of the whole document: the MCP server computes the same one
    if (method === 'workspace.read') return { doc: redacted, revision, name: s.workspaces.find((w) => w.id === p.workspaceId)?.name };

    if (p.baseRevision !== revision) throw new BridgeError('ECONFLICT', 'The workspace changed since it was read: read it again.');
    if (!p.doc || typeof p.doc !== 'object') throw new BridgeError('EBADREQUEST', 'Missing document');
    const tool = String(p.tool || 'agent');
    const changes: string[] = Array.isArray(p.changes) ? p.changes.map(String).slice(0, 200) : [];
    // What needs approval is decided here, from the two documents: the caller's `sensitive` / `approval` are ignored
    // (a process that is not the MCP server could send anything). The window is skipped only if the user said so.
    const sensitive = sensitiveChanges(redacted, p.doc as WorkspaceData, secretValuesOf(dataOf(s)).collections);

    const merged = restoreSecrets(p.doc as WorkspaceData, dataOf(s));
    const guard = (st: AppState, doc: WorkspaceData) => {
      const open = dirtyTabConflicts(st.tabs, dirtyRef.current, dataOf(st), doc);
      if (open.length) throw new BridgeError('EDIRTY', `Unsaved edits in the app on ${open.slice(0, 5).map((n) => `"${n}"`).join(', ')}${open.length > 5 ? ' and more' : ''}: ask the user to save or discard them, then retry. Nothing was applied.`);
    };
    guard(s, merged);

    // Two separate switches: not asking about edits does not mean not asking about deletions.
    const skip = s.settings.agentSkipApproval === true || (s.settings.agentSkipApprovalFor ?? []).includes(s.activeWorkspaceId);
    const askAbout = skip ? [] : sensitive;
    const removed = s.settings.agentSkipDeleteConfirm === true ? [] : deletions(redacted, p.doc as WorkspaceData);
    if (askAbout.length > 0 || removed.length > 0) {
      if (!(await ask({ tool, changes, sensitive: askAbout, removed, timeoutMs: p.approvalTimeoutMs }))) {
        throw new BridgeError('EREJECTED', 'The user refused (or did not answer) the approval for these changes. Nothing was applied.');
      }
    }

    const now = stateRef.current;
    if (await revisionWithoutTokens(redactDoc(dataOf(now))) !== await revisionWithoutTokens(redacted)) throw new BridgeError('ECONFLICT', 'The workspace changed while waiting: read it again.');
    const before = dataOf(now);
    guard(now, restoreSecrets(p.doc as WorkspaceData, before)); // an edit may have started while the approval was open
    try { await SnapshotEngine.createSnapshot(now.activeWorkspaceId, before, `Before agent: ${tool}`); } catch { /* the in-memory undo below still works */ }
    // at once: the server reads the workspace again as soon as it has the answer, for the revision of its next change
    flushSync(() => dispatch({ type: 'APPLY_AGENT_CHANGES', payload: keepTokens(restoreSecrets(p.doc as WorkspaceData, before), stateRef.current) }));
    undoSeq.current += 1;
    setUndo({ n: undoSeq.current, tool, data: before, workspaceId: now.activeWorkspaceId });
    return { applied: true };
  }, [dispatch]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Every change an agent asks for is journaled (what, never values; the outcome, also when it was refused). */
  const handle = useCallback(async (method: string, p: Record<string, any>): Promise<unknown> => {
    const op = method.startsWith('workspace.') ? method.slice(10) : '';
    const journaled = op === 'apply' || ['create', 'rename', 'duplicate', 'delete'].includes(op);
    const base = { at: new Date().toISOString(), tool: String(p.tool || (op === 'apply' ? 'agent' : `${op}_workspace`)), workspaceId: String(p.workspaceId ?? p.id ?? ''), basis: typeof p.basis === 'string' ? p.basis : undefined };
    const names = op === 'apply' ? (Array.isArray(p.changes) ? p.changes.map(String) : []) : [`${op} workspace${p.name ? ` "${String(p.name)}"` : ''}`];
    try {
      const r = await handleInner(method, p);
      if (journaled) void appendJournal({ ...base, outcome: 'applied', changes: names });
      return r;
    } catch (e) {
      const err = e as { code?: string; message?: string };
      if (journaled) void appendJournal({ ...base, outcome: ['EREJECTED', 'EDIRTY', 'ECONFLICT', 'EREFUSED'].includes(err.code ?? '') ? 'refused' : 'failed', changes: names, error: `${err.code ?? 'EFAILED'}: ${String(err.message ?? '').slice(0, 300)}` });
      throw e;
    }
  }, [handleInner]);

  useEffect(() => {
    const a = api();
    if (!a) return undefined;
    return a.mcpOnRequest(async ({ reqId, method, params }) => {
      try { a.mcpRespond(reqId, await handle(method, params || {})); } catch (e) {
        const err = e as { code?: string; message?: string };
        a.mcpRespond(reqId, undefined, { code: err.code || 'EFAILED', message: err.message || String(e) });
      }
    });
  }, [handle]);

  useEffect(() => {
    if (!pending) return undefined;
    const t = setInterval(() => setLeft(Math.max(0, Math.round((pending.deadline - Date.now()) / 1000))), 500);
    return () => clearInterval(t);
  }, [pending]);

  useEffect(() => { if (!undo) return undefined; const t = setTimeout(() => setUndo(null), 90000); return () => clearTimeout(t); }, [undo?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  // Undo restores the whole workspace as it was before the agent: only offered while nothing else was saved since.
  useEffect(() => {
    if (!undo) { setUndoStale(false); return undefined; }
    let live = true;
    stableRevision(state).then((rev) => {
      if (!live) return;
      if (!undo.afterRev) setUndo({ ...undo, afterRev: rev }); // first render after the change: this is the state it produced
      else setUndoStale(rev !== undo.afterRev || undo.workspaceId !== state.activeWorkspaceId);
    });
    return () => { live = false; };
  }, [state, undo]);

  async function restoreTrashed(t: Trashed) {
    await StorageDriver.writeWorkspace(t.workspace.id, t.data);
    dispatch({ type: 'ADD_WORKSPACE_ENTRY', payload: t.workspace });
    await StorageDriver.writeManifest({ workspaces: [...stateRef.current.workspaces, t.workspace], activeWorkspaceId: stateRef.current.activeWorkspaceId });
    setTrashed(null);
  }

  if (!agent.available || !agent.enabled) return null;
  return (
    <>
      <div className="fixed bottom-8 right-3 z-40 flex items-center gap-2 rounded-full border border-orange-500/50 bg-slate-900/95 px-3 py-1 text-[11px] text-orange-300 shadow" title="An agent can read and change the open workspace (Settings → Agent)">
        <span className="h-2 w-2 rounded-full bg-orange-400" /> Agent access on
      </div>

      {undo && !pending && (() => {
        const blocked = dirtyTabConflicts(state.tabs, dirtyIds, dataOf(state), undo.data);
        return (
          <div className="fixed bottom-16 right-3 z-40 flex items-center gap-3 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-300 shadow-lg">
            <span>An agent changed this workspace ({undo.tool}).{blocked.length > 0 && ` Save or discard your edits on ${blocked.slice(0, 3).map((n) => `"${n}"`).join(', ')} to undo.`}{undoStale && ' You changed things since: undo would discard that. Restore the snapshot "Before agent" from the snapshot history instead.'}</span>
            <button className="text-orange-400 hover:underline disabled:text-slate-600 disabled:no-underline" disabled={blocked.length > 0 || undoStale || !undo.afterRev} onClick={() => { if (undo.workspaceId === stateRef.current.activeWorkspaceId) dispatch({ type: 'APPLY_AGENT_CHANGES', payload: { ...keepTokens(undo.data, stateRef.current), cookieJar: stateRef.current.cookieJar, activeDatabaseId: stateRef.current.activeDatabaseId, activeEnvironmentId: stateRef.current.activeEnvironmentId } }); setUndo(null); }}>Undo</button>
            <button className="text-slate-500 hover:text-slate-300" onClick={() => setUndo(null)}>Dismiss</button>
          </div>
        );
      })()}

      {trashed && (
        <div className="fixed bottom-28 right-3 z-40 flex items-center gap-3 rounded-lg border border-red-500/40 bg-slate-900 px-3 py-2 text-xs text-slate-300 shadow-lg">
          <span>An agent deleted the workspace "{trashed.workspace.name}".</span>
          <button className="text-orange-400 hover:underline" onClick={() => { void restoreTrashed(trashed); }}>Restore</button>
          <button className="text-slate-500 hover:text-slate-300" onClick={() => setTrashed(null)}>Dismiss</button>
        </div>
      )}

      {pending && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60">
          <div role="dialog" aria-label="Agent approval" className="w-[520px] max-h-[80vh] overflow-y-auto rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-2xl space-y-3">
            <h3 className="text-sm font-semibold text-slate-200">{pending.query ? 'An agent wants to query a database' : pending.removed.length > 0 ? 'An agent wants to delete' : 'An agent wants to change scripts, URLs, authentication or variables'}</h3>
            {pending.query ? (
              <>
                <p className="text-xs text-slate-400">First query of this session on <span className="font-mono text-slate-200">{pending.query.connection}</span>. Accepting also covers its next queries until you close the app, unless the connection is edited. The query only reads, but the account of the connection should itself be read-only.</p>
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded border border-slate-700 bg-slate-950/60 p-2 text-[11px] text-slate-100">{pending.query.sql}</pre>
                <p className="text-[11px] text-slate-500">{pending.query.sql.length.toLocaleString()} characters: the whole query is shown, scroll to read it all.</p>
              </>
            ) : (
              <p className="text-xs text-slate-400">Tool: <code className="font-mono">{pending.tool}</code>. Nothing is applied until you accept. A snapshot is taken first, and you can undo afterwards.</p>
            )}
            {pending.removed.length > 0 && (
              <ul className="max-h-48 overflow-auto rounded border border-red-500/40 bg-red-950/20 p-2 space-y-1 text-xs text-red-200">
                {pending.removed.map((r, i) => <li key={i} className="break-all">{r}</li>)}
              </ul>
            )}
            <div className="space-y-2">
              {pending.sensitive.map((c, i) => (
                <div key={i} className="rounded border border-slate-700 bg-slate-950/60 p-2">
                  <div className="text-[11px] font-medium text-orange-300 mb-1">{c.label}</div>
                  {c.before !== null && <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all text-[11px] text-red-300/80 line-through decoration-red-400/40">{c.before}</pre>}
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all text-[11px] text-slate-100">{c.after ?? '(removed)'}</pre>
                </div>
              ))}
            </div>
            {pending.changes.length > 0 && (
              <details className="text-[11px] text-slate-400">
                <summary className="cursor-pointer">All changes of this call ({pending.changes.length})</summary>
                <ul className="mt-1 space-y-0.5 font-mono">{pending.changes.map((c, i) => <li key={i}>{c}</li>)}</ul>
              </details>
            )}
            <p className="text-[11px] text-slate-500">Refused automatically in {left}s. Secret values are never shown to the agent.</p>
            <div className="flex gap-2 pt-1">
              <button className="flex-1 rounded bg-orange-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-orange-500" onClick={() => pending.decide(true)}>Accept all</button>
              <button className="flex-1 rounded bg-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-600" onClick={() => pending.decide(false)}>Refuse all</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
