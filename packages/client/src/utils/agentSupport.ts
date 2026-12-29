/**
 * Small helpers of the agent channel that touch the app data folder: the journal of what an agent changed, the
 * backup of the workspace list before it is changed, and what the connected MCP server said about its rights.
 */

import type { ConsoleEntry } from '../types';

interface FileAPI {
  getDataDir: () => Promise<string>;
  readJsonFile: (filePath: string) => Promise<unknown>;
  writeJsonFile: (filePath: string, data: unknown) => Promise<void>;
}
const api = (): FileAPI | null => {
  const a = (window as unknown as { electronAPI?: FileAPI }).electronAPI;
  return a && typeof a.getDataDir === 'function' ? a : null;
};

/** One request an agent ran: no URL, header or body. */
export interface JournalRun {
  method: string;
  host: string;
  status: number | null;
  durationMs: number;
  passed: number;
  failed: number;
  error: boolean;
  collectionId?: string;
  itemId?: string;
}

export interface JournalEntry {
  at: string;
  tool: string;
  workspaceId?: string;
  /** `ok`: a read or a run; the others are changes, or anything refused or failed. */
  outcome: 'applied' | 'ok' | 'refused' | 'failed';
  runs?: JournalRun[];
  /** Names of what changed, never values. */
  changes?: string[];
  basis?: string;
  error?: string;
}

const MAX_JOURNAL = 500;
let journalQueue: Promise<void> = Promise.resolve();

/** Append to <app data>/mcp-journal.json (the last 500 entries). Never throws: a journal problem must not block a change. */
export function appendJournal(entry: JournalEntry): Promise<void> {
  journalQueue = journalQueue.then(async () => {
    const a = api();
    if (!a) return;
    try {
      const file = `${await a.getDataDir()}/mcp-journal.json`;
      const old = await a.readJsonFile(file).catch(() => null);
      const list = Array.isArray(old) ? old : [];
      list.push({ ...entry, changes: entry.changes?.slice(0, 50) });
      await a.writeJsonFile(file, list.slice(-MAX_JOURNAL));
      journalChanged();
    } catch { /* best effort */ }
  });
  return journalQueue;
}

const journalListeners = new Set<() => void>();
/** Called each time the journal changes, so that an open view follows. */
export const subscribeJournal = (l: () => void) => { journalListeners.add(l); return () => { journalListeners.delete(l); }; };
const journalChanged = () => journalListeners.forEach((l) => l());

const journalFile = async (a: FileAPI) => `${await a.getDataDir()}/mcp-journal.json`;

/** The journal, newest first. */
export async function readJournal(): Promise<JournalEntry[]> {
  const a = api();
  if (!a) return [];
  await journalQueue;
  const list = await a.readJsonFile(await journalFile(a)).catch(() => null);
  return Array.isArray(list) ? (list.filter((e) => e && typeof e.tool === 'string') as JournalEntry[]).reverse() : [];
}

export function clearJournal(): Promise<void> {
  journalQueue = journalQueue.then(async () => {
    const a = api();
    if (!a) return;
    try { await a.writeJsonFile(await journalFile(a), []); journalChanged(); } catch { /* best effort */ }
  });
  return journalQueue;
}

// What the MCP server reports about reads and runs comes from another process: every field is checked again here.
const LOG_PER_MINUTE = 120;
let logTimes: number[] = [];

/** False when the server reports faster than a journal is of any use. */
export function allowLog(now = Date.now()): boolean {
  logTimes = logTimes.filter((t) => now - t < 60000);
  if (logTimes.length >= LOG_PER_MINUTE) return false;
  logTimes.push(now);
  return true;
}

const count = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.round(v), 0), max) : 0);
const idOf = (v: unknown) => (typeof v === 'string' && v && v.length <= 100 ? v : undefined);

export function parseAgentLog(p: Record<string, unknown>): JournalEntry | null {
  if (typeof p.tool !== 'string' || !/^[a-z_]{1,40}$/.test(p.tool)) return null;
  if (p.outcome !== 'ok' && p.outcome !== 'refused' && p.outcome !== 'failed') return null;
  const runs = (Array.isArray(p.runs) ? p.runs.slice(0, 50) : [])
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .map((r): JournalRun => ({
      method: typeof r.method === 'string' && /^[A-Z]{1,15}$/.test(r.method) ? r.method : '?',
      // a host name only: anything that could carry a path, a query or credentials is dropped
      host: typeof r.host === 'string' && r.host.length <= 260 && !/[\s/?#@\\]/.test(r.host) ? r.host : '',
      status: typeof r.status === 'number' && Number.isInteger(r.status) && r.status >= 0 && r.status < 1000 ? r.status : null,
      durationMs: count(r.durationMs, 3600000),
      passed: count(r.passed, 100000),
      failed: count(r.failed, 100000),
      error: r.error === true,
      collectionId: idOf(r.collectionId),
      itemId: idOf(r.itemId),
    }));
  return {
    at: new Date().toISOString(),
    tool: p.tool,
    outcome: p.outcome,
    ...(typeof p.error === 'string' && /^[A-Z_]{1,40}$/.test(p.error) ? { error: p.error } : {}),
    ...(runs.length ? { runs } : {}),
  };
}

/** Copy of the workspace list before an agent changes it (create, rename, duplicate, delete). */
export async function backupManifest(manifest: unknown): Promise<void> {
  const a = api();
  if (!a) return;
  try { await a.writeJsonFile(`${await a.getDataDir()}/workspaces-trash/manifest-${Date.now()}.json`, manifest); } catch { /* best effort */ }
}

// ── what the connected MCP server told us about its rights ────────────────────────────────────────────────────
export interface AgentHello { at: number; rights: string[]; readOnly?: boolean; /** the rights the server runs with, as a policy document: prefills the Rights grid */ policy?: Record<string, unknown>; /** the features it has rights for; older servers do not say */ features?: string[] }
let hello: AgentHello | null = null;
const listeners = new Set<() => void>();
export const setHello = (h: AgentHello | null) => { hello = h; listeners.forEach((l) => l()); };
export const getHello = () => hello;
export const subscribeHello = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** Parse what the server sends: a short list of text lines (never trusted as markup). */
export function parseHello(p: Record<string, unknown>): AgentHello {
  const rights = Array.isArray(p.rights) ? p.rights.filter((x): x is string => typeof x === 'string').slice(0, 40).map((x) => x.slice(0, 400)) : [];
  const policy = p.policy && typeof p.policy === 'object' && !Array.isArray(p.policy) && JSON.stringify(p.policy).length < 20000 ? JSON.parse(JSON.stringify(p.policy)) as Record<string, unknown> : undefined;
  const features = Array.isArray(p.features) ? p.features.filter((x): x is string => typeof x === 'string').slice(0, 40) : undefined;
  return { at: Date.now(), rights, ...(policy ? { policy } : {}), ...(features ? { features } : {}) };
}

// ── what an agent run shows in the console (--app) ─────────────────────────────────────────────────────────────
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');

/**
 * The runs an agent made, as console entries. The server already masked them; each field is checked again here, and
 * headers and bodies are never part of it.
 */
export function parseAgentConsole(p: Record<string, unknown>, now = Date.now()): ConsoleEntry[] {
  if (!Array.isArray(p.console)) return [];
  const lines = p.console.slice(0, 50).filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && !Array.isArray(r));
  return lines.map((r, i): ConsoleEntry => {
    const status = typeof r.status === 'number' && Number.isInteger(r.status) && r.status >= 0 && r.status < 1000 ? r.status : null;
    const tests = (Array.isArray(r.tests) ? r.tests.slice(0, 100) : [])
      .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
      .map((t) => ({ name: text(t.name, 300), passed: t.passed === true ? true : t.passed === false ? false : null, error: typeof t.error === 'string' ? t.error.slice(0, 500) : null, ...(t.passed === null ? { skipped: true } : {}) }));
    const scriptLogs = (Array.isArray(r.logs) ? r.logs.slice(0, 50) : [])
      .filter((l): l is Record<string, unknown> => !!l && typeof l === 'object')
      .map((l) => ({ level: (['log', 'warn', 'error', 'info'].includes(String(l.level)) ? l.level : 'log') as 'log' | 'warn' | 'error' | 'info', args: [text(l.message, 1000)] }));
    const error = typeof r.error === 'string' && r.error ? r.error.slice(0, 500) : null;
    return {
      id: `${now.toString(36)}-${i}-${Math.random().toString(36).slice(2)}`,
      timestamp: now + i,
      method: typeof r.method === 'string' && /^[A-Z]{1,15}$/.test(r.method) ? r.method : '?',
      url: text(r.url, 2000),
      requestHeaders: [],
      scriptLogs,
      source: 'agent',
      response: {
        status: status ?? 0,
        statusText: text(r.statusText, 100),
        responseTime: count(r.durationMs, 3600000),
        size: count(r.size, 1e12),
        headers: {},
        body: '',
        testResults: tests,
        error,
      },
    };
  });
}
