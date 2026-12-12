import { readSchedules } from './schedules';
import type { Schedule, ScheduleStatus } from './schedules';

// The schedules of the active workspace, kept in this browser/app profile only (never in a collection or an export:
// the webhook URLs are secrets), plus what the server last reported. A tiny external store so the always-mounted
// sync and the Schedules tab see the same data.

export interface ScheduleSnapshot {
  workspaceId: string;
  schedules: Schedule[];
  statuses: ScheduleStatus[];
  /** Schedules the server was not given, with the reason (the collection is gone, ...). */
  skipped: Record<string, string>;
  /** The server could not be reached or refused the list. */
  error: string | null;
  loadedAt: number;
}

const key = (workspaceId: string) => `apilix_schedules_${workspaceId}`;
const listeners = new Set<() => void>();
let snapshot: ScheduleSnapshot = { workspaceId: '', schedules: [], statuses: [], skipped: {}, error: null, loadedAt: 0 };

function emit() { for (const l of [...listeners]) l(); }

export function subscribeSchedules(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export function getScheduleSnapshot(): ScheduleSnapshot { return snapshot; }

export function loadSchedulesFor(workspaceId: string): void {
  if (snapshot.workspaceId === workspaceId) return;
  let raw: unknown = null;
  try { raw = JSON.parse(localStorage.getItem(key(workspaceId)) ?? 'null'); } catch { raw = null; }
  snapshot = { workspaceId, schedules: readSchedules(raw), statuses: [], skipped: {}, error: null, loadedAt: Date.now() };
  emit();
}

export function setSchedules(next: Schedule[]): void {
  if (!snapshot.workspaceId) return;
  try { localStorage.setItem(key(snapshot.workspaceId), JSON.stringify(next)); } catch { /* quota: the in-memory list still works */ }
  snapshot = { ...snapshot, schedules: next };
  emit();
}

export function setServerState(patch: Partial<Pick<ScheduleSnapshot, 'statuses' | 'skipped' | 'error'>>): void {
  snapshot = { ...snapshot, ...patch };
  emit();
}

/** For tests. */
export function resetScheduleStore(): void {
  snapshot = { workspaceId: '', schedules: [], statuses: [], skipped: {}, error: null, loadedAt: 0 };
  emit();
}
