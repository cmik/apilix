import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useApp } from '../store';
import { getScheduleStatuses, putSchedules } from '../api';
import { saveRenewedTokens } from '../utils/oauthRenewals';
import { buildServerSchedules } from '../utils/schedules';
import { getScheduleSnapshot, loadSchedulesFor, setServerState, subscribeSchedules } from '../utils/scheduleStore';

const SEND_DELAY_MS = 1500;
const POLL_MS = 5000;
const POLL_IDLE_MS = 30000;

function message(e: unknown): string {
  const err = e as { response?: { data?: { error?: string } }; message?: string };
  return err?.response?.data?.error ?? err?.message ?? 'The server could not be reached';
}

/**
 * Keeps the local server in step with the schedules: sends the list (collections, environments, ... included, as they
 * are now) a moment after anything it depends on changes, and reads back what happened. Always mounted, renders nothing,
 * because the schedules run for as long as the app is open, not only while their tab is.
 */
export default function SchedulesSync() {
  const { state, syncAiConfig } = useApp();
  const snap = useSyncExternalStore(subscribeSchedules, getScheduleSnapshot);
  const lastSent = useRef<string>('');
  const [resend, setResend] = useState(0);

  useEffect(() => { if (state.storageReady && state.activeWorkspaceId) loadSchedulesFor(state.activeWorkspaceId); }, [state.storageReady, state.activeWorkspaceId]);

  const ctx = useMemo(() => ({
    flows: state.flows,
    collections: state.collections,
    environments: state.environments,
    globals: state.globalVariables,
    collectionVariables: state.collectionVariables,
    databases: state.databases,
    schemas: state.responseSchemas ?? [],
    schemaMode: state.schemaRunMode,
      settings: state.settings,
      globalVariableMeta: state.globalVariableMeta,
  }), [state.flows, state.collections, state.environments, state.globalVariables, state.collectionVariables, state.databases, state.responseSchemas, state.schemaRunMode, state.settings, state.globalVariableMeta]);

  // Send the list when it, or what it runs, changed.
  useEffect(() => {
    if (!snap.workspaceId || snap.workspaceId !== state.activeWorkspaceId) return;
    const timer = setTimeout(async () => {
      const { schedules, skipped } = buildServerSchedules(snap.schedules, ctx);
      const body = JSON.stringify(schedules);
      if (body === lastSent.current) { setServerState({ skipped }); return; }
      try {
        // the server only has the AI settings in memory: when it forgot the list, it forgot them too
        if (schedules.some(s => (s as { allowAi?: boolean }).allowAi)) await syncAiConfig().catch(() => { /* the runs say what is wrong */ });
        const statuses = await putSchedules(schedules);
        lastSent.current = body;
        setServerState({ statuses, skipped, error: null });
      } catch (e) {
        lastSent.current = '';
        setServerState({ skipped, error: message(e) });
      }
    }, SEND_DELAY_MS);
    return () => clearTimeout(timer);
  }, [snap.workspaceId, snap.schedules, ctx, state.activeWorkspaceId, resend]);

  // Read what happened; if the server forgot the list (it restarted), send it again.
  const wanted = snap.schedules.length;
  useEffect(() => {
    if (!snap.workspaceId) return;
    let stopped = false;
    const every = state.view === 'schedules' ? POLL_MS : POLL_IDLE_MS;
    const tick = async () => {
      if (wanted === 0 && getScheduleSnapshot().statuses.length === 0) return;
      try {
        const statuses = await getScheduleStatuses();
        if (stopped) return;
        const expected = Object.keys(getScheduleSnapshot().skipped).length;
        if (statuses.length + expected < wanted) { lastSent.current = ''; setResend(n => n + 1); }
        setServerState({ statuses, error: null });
        void saveRenewedTokens(); // a schedule may have run
      } catch (e) {
        if (!stopped) setServerState({ error: message(e) });
      }
    };
    void tick();
    const id = setInterval(tick, every);
    return () => { stopped = true; clearInterval(id); };
  }, [snap.workspaceId, state.view, wanted]);

  return null;
}
