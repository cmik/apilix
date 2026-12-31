import { workspaceDataForSync } from './utils/workspaceDataFromState';
import { assertUnchangedSince, withCurrentTokens } from './utils/syncGuard';
import { receiveSynced, pendingAfterSync, unsentBase } from './utils/scriptQuarantine';
import McpBridge, { useAgentAccess } from './components/McpBridge';
import { useState, useRef, useEffect, useCallback, lazy, Suspense, startTransition } from 'react';
import VarInput from './components/VarInput';
import { API_BASE } from './api';
import { isWebOnly } from './light/mode';
import { getAgent, onAgentChange } from './light/agent';
import { RequiresAgent, OPEN_AI_SETTINGS_EVENT, OPEN_LOCAL_AGENT_EVENT } from './components/NeedsAgent';
import { apiFetch } from './utils/serverAuth';
import { useApp, generateId } from './store';
import type { AppEnvironment, CollectionItem, WorkspaceData, SyncConfig, SyncMetadata, ConflictPackage } from './types';
import { normalizeVariableName, storageKeyError } from './utils/variableUtils';
import Sidebar from './components/Sidebar';
import ActivityBar from './components/ActivityBar';
import { IconSidebar } from './components/Icons';
import { useSidebarCollapsed, SHOW_SIDEBAR_EVENT } from './utils/useSidebarCollapsed';
import { useIsMobile } from './utils/useIsMobile';
import SchedulesSync from './components/SchedulesSync';
import OAuthTokenSaver from './components/OAuthTokenSaver';
import DomainSeeder from './components/DomainSeeder';
import RequestBuilder from './components/RequestBuilder';
import ResponseViewer from './components/ResponseViewer';
import { canCapture } from './utils/desktopFeatures';
import MobilePaneSwitch, { type MobilePane } from './components/MobilePaneSwitch';
const EnvironmentPanel = lazy(() => import('./components/EnvironmentPanel'));
const ConsolePanel = lazy(() => import('./components/ConsolePanel'));
import StatusBar from './components/StatusBar';
import TabBar from './components/TabBar';
import WhatsNewPanel from './components/WhatsNewPanel';
import UpdateNotice from './components/UpdateNotice';
const GlobalVariablesPanel = lazy(() => import('./components/GlobalVariablesPanel'));
import ConfirmModal from './components/ConfirmModal';import UndecryptableSecretsNotice from './components/UndecryptableSecretsNotice';

import { IconEye } from './components/Icons';

const RunnerPanel = lazy(() => import('./components/RunnerPanel'));
const MockServerPanel = lazy(() => import('./components/MockServerPanel'));
const BrowserCapturePanel = lazy(() => import('./components/BrowserCapturePanel'));
const DatabasePanel = lazy(() => import('./components/DatabasePanel'));
const SchemaLibraryPanel = lazy(() => import('./components/SchemaLibraryPanel'));
const SchedulesPanel = lazy(() => import('./components/SchedulesPanel'));
const FlowsPanel = lazy(() => import('./components/FlowsPanel'));
const CookieManagerModal = lazy(() => import('./components/CookieManagerModal'));
const ConflictMergeModal = lazy(() => import('./components/ConflictMergeModal'));
const SettingsModal = lazy(() => import('./components/SettingsModal'));
const VariableScopeInspector = lazy(() => import('./components/VariableScopeInspector'));
import type { SettingsTab } from './components/SettingsModal';
import * as StorageDriver from './utils/storageDriver';
import * as SnapshotEngine from './utils/snapshotEngine';
import {
  push as syncPush,
  pullWithMeta as syncPullWithMeta,
  pullForMerge,
  applyMerged as syncApplyMerged,
  rebaseAfterStale,
  getRemoteSyncState,
  hasLocalUnpushedChanges,
  syncBaseOf,
  ConflictError,
  StaleVersionError,
} from './utils/syncEngine';
import {
  buildUnsavedRequestTabsConfirmMessage,
  getUnsavedRequestTabSummary,
  saveExistingRequestTabs,
  requestWorkspaceSwitchGuard,
  type WorkspaceSwitchDecision,
  type UnsavedRequestTabSummary,
} from './utils/requestTabSyncGuard';
import {
  getQuickSyncInitialPhase,
  getQuickSyncMergeAction,
  getQuickSyncSuccessMessage,
} from './utils/quickSyncFlow';
import { hasContent } from './utils/loadedShape';
import { useUpdateCheck } from './utils/useUpdateCheck';
import { useStartupSpecCheck } from './hooks/useStartupSpecCheck';



// --- Env Quick Panel ---

function EnvQuickPanel({ env, onClose }: { env: AppEnvironment; onClose: () => void }) {
  const { dispatch } = useApp();
  const [rows, setRows] = useState(env.values.map(v => ({ ...v })));
  const [showBackdropWarning, setShowBackdropWarning] = useState(false);
  const [pendingFocusRow, setPendingFocusRow] = useState<number | null>(null);
  const keyInputRefs = useRef<Record<number, HTMLInputElement | null>>({});
  const [filter, setFilter] = useState('');
  const filterInputRef = useRef<HTMLInputElement>(null);
  const filterTerm = filter.trim().toLowerCase();

  // Focus the filter field as soon as the panel opens
  useEffect(() => { filterInputRef.current?.focus(); }, []);

  useEffect(() => {
    setRows(env.values.map(v => ({ ...v })));
  }, [env._id]);

  useEffect(() => {
    if (pendingFocusRow === null) return;
    const input = keyInputRefs.current[pendingFocusRow];
    if (input) {
      input.focus();
      setPendingFocusRow(null);
    }
  }, [rows, pendingFocusRow]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') onClose(); }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  /** Match on key or (non-secret) value; rows still being created (empty key) always stay visible. */
  function matchesFilter(row: { key: string; value: string; secret?: boolean }) {
    if (!filterTerm || !row.key) return true;
    return row.key.toLowerCase().includes(filterTerm)
      || (!row.secret && row.value.toLowerCase().includes(filterTerm));
  }

  function update(i: number, field: 'key' | 'value', val: string) {
    setRows(r => r.map((row, idx) => idx === i ? { ...row, [field]: val } : row));
  }
  function toggle(i: number) {
    setRows(r => r.map((row, idx) => idx === i ? { ...row, enabled: !row.enabled } : row));
  }
  function toggleSecret(i: number) {
    setRows(r => r.map((row, idx) => idx === i ? { ...row, secret: !row.secret } : row));
  }
  function remove(i: number) {
    setRows(r => r.filter((_, idx) => idx !== i));
  }
  function addRow() {
    setRows(r => {
      const nextRows = [...r, { key: '', value: '', enabled: true, secret: false }];
      setPendingFocusRow(nextRows.length - 1);
      return nextRows;
    });
  }
  function save() {
    const hasErrors = rows.some(r => storageKeyError(r.key) !== null);
    if (hasErrors) return;
    dispatch({ type: 'UPDATE_ENVIRONMENT', payload: { ...env, values: rows.filter(r => r.key.trim()).map(r => ({ ...r, key: normalizeVariableName(r.key) })) } });
    onClose();
  }

  /** Called by the backdrop click: saves & closes if valid, otherwise keeps the
   *  panel open and shows a banner so the user knows why it didn't close. */
  function tryCloseOrWarn() {
    const hasErrors = rows.some(r => storageKeyError(r.key) !== null);
    if (!hasErrors) {
      save();
    } else {
      setShowBackdropWarning(true);
    }
  }

  return (
    <>
      {/* backdrop */}
      <div className="fixed inset-0 z-40" onClick={tryCloseOrWarn} />
      {/* panel */}
      <div className="fixed inset-y-0 right-0 z-50 w-96 bg-slate-900 border-l border-slate-700 shadow-2xl flex flex-col">
        {/* header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-700 shrink-0">
          <div className="min-w-0">
            <p className="text-xs text-slate-500 font-medium uppercase tracking-wide">Environment</p>
            <p className="text-sm font-semibold text-white truncate">{env.name}</p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={save}
              disabled={rows.some(r => storageKeyError(r.key) !== null)}
              className="px-3 py-1.5 bg-orange-600 hover:bg-orange-500 text-white text-xs rounded font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Save
            </button>
            <button
              onClick={onClose}
              className="text-slate-500 hover:text-slate-200 text-xl leading-none px-1"
            >
              ×
            </button>
          </div>
        </div>

        {/* filter */}
        <div className="px-3 py-2 border-b border-slate-800 shrink-0">
          <div className="relative">
            <input
              ref={filterInputRef}
              type="text"
              value={filter}
              onChange={e => setFilter(e.target.value)}
              onKeyDown={e => { if (e.key === 'Escape' && filter) { e.stopPropagation(); setFilter(''); } }}
              placeholder="Filter variables…"
              aria-label="Filter variables"
              spellCheck={false}
              className="w-full bg-slate-800 border border-slate-700 focus:border-orange-500 rounded px-2 py-1 pr-6 text-xs font-mono text-slate-200 placeholder:text-slate-500 focus:outline-none"
            />
            {filter && (
              <button
                type="button"
                onClick={() => { setFilter(''); filterInputRef.current?.focus(); }}
                aria-label="Clear filter"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200 text-sm leading-none"
              >
                ×
              </button>
            )}
          </div>
        </div>

        {/* variables list */}
        <div className="flex-1 overflow-y-auto px-3 py-2">
          <UndecryptableSecretsNotice secretValues={rows.filter(r => r.secret).map(r => r.value)} />
          {rows.length === 0 && (
            <p className="text-slate-600 text-xs text-center py-6 italic">No variables yet</p>
          )}
          {rows.length > 0 && filterTerm && !rows.some(matchesFilter) && (
            <p className="text-slate-600 text-xs text-center py-6 italic">No variable matches “{filter.trim()}”</p>
          )}
          {rows.map((row, i) => {
            if (!matchesFilter(row)) return null;
            const keyErr = storageKeyError(row.key);
            return (
              <div key={i} className="mb-1.5 group">
                <div className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={row.enabled}
                    onChange={() => toggle(i)}
                    className="accent-orange-500 shrink-0"
                  />
                  <input
                    ref={el => {
                      keyInputRefs.current[i] = el;
                    }}
                    value={row.key}
                    onChange={e => update(i, 'key', e.target.value)}
                    placeholder="key"
                    className={`flex-1 min-w-0 bg-slate-800 border rounded px-2 py-1 text-xs font-mono text-slate-200 focus:outline-none ${
                      keyErr ? 'border-red-500 focus:border-red-400' : 'border-slate-700 focus:border-orange-500'
                    } ${!row.enabled ? 'opacity-40' : ''}`}
                  />
                  <VarInput
                    key={`${i}:${row.key}`}
                    type={row.secret ? 'password' : 'text'}
                    value={row.value}
                    onChange={v => update(i, 'value', v)}
                    placeholder="value"
                    className={`flex-1 min-w-0 bg-slate-800 border border-slate-700 focus:border-orange-500 rounded px-2 py-1 text-xs font-mono text-slate-200 focus:outline-none ${!row.enabled ? 'opacity-40' : ''}`}
                  />
                  <button
                    onClick={() => toggleSecret(i)}
                    title={row.secret ? 'Secret — encrypted on disk (local only). Remote sync sends plaintext unless \"Encrypt remote data\" is enabled. Click to make plain.' : 'Make secret — will be encrypted on disk (local only). Enable \"Encrypt remote data\" in sync settings to protect it remotely.'}
                    className={`shrink-0 p-0.5 rounded transition-colors ${
                      row.secret ? 'text-orange-400 hover:text-orange-300' : 'text-slate-600 hover:text-slate-400'
                    }`}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                      {row.secret ? (
                        <>
                          <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                          <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                        </>
                      ) : (
                        <>
                          <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                          <path d="M7 11V7a5 5 0 0 1 9.9-1" />
                          <line x1="2" y1="2" x2="22" y2="22" />
                        </>
                      )}
                    </svg>
                  </button>
                  <button
                    onClick={() => remove(i)}
                    className="text-slate-600 hover:text-red-400 text-base leading-none opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
                  >
                    ×
                  </button>
                </div>
                {keyErr && (
                  <p className="text-[10px] text-red-400 pl-5 mt-0.5">{keyErr}</p>
                )}
              </div>
            );
          })}
          <button
            onClick={addRow}
            className="mt-2 text-xs text-slate-500 hover:text-orange-400 transition-colors self-start"
          >
            + Add variable
          </button>
        </div>

        {/* footer */}
        <div className="px-3 py-2 border-t border-slate-700 shrink-0 flex flex-col gap-1.5">
          {showBackdropWarning && (
            <p className="text-xs text-red-400">
              Fix variable name errors before closing, or press × to discard.
            </p>
          )}
        </div>
      </div>
    </>
  );
}

// --- Environment selector ---

function EnvironmentSelector() {
  const { state, dispatch } = useApp();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);

  const sorted = [...state.environments].sort((a, b) => a.name.localeCompare(b.name));
  const filtered = query.trim()
    ? sorted.filter(e => e.name.toLowerCase().includes(query.trim().toLowerCase()))
    : sorted;

  const activeEnv = state.environments.find(e => e._id === state.activeEnvironmentId);

  useEffect(() => {
    function handleOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setQuery('');
        setCreating(false);
        setNewName('');
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  function select(id: string | null) {
    dispatch({ type: 'SET_ACTIVE_ENV', payload: id });
    setOpen(false);
    setQuery('');
    setCreating(false);
    setNewName('');
  }

  function createEnv() {
    const id = generateId();
    dispatch({ type: 'ADD_ENVIRONMENT', payload: { _id: id, name: newName.trim() || 'New Environment', values: [] } });
    dispatch({ type: 'SET_ACTIVE_ENV', payload: id });
    setCreating(false);
    setNewName('');
    setOpen(false);
    setQuery('');
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        onClick={() => { setOpen(o => !o); setQuery(''); setCreating(false); setNewName(''); }}
        className="flex items-center gap-1 bg-slate-700 border border-slate-600 rounded px-2 py-1 text-xs text-slate-300 hover:border-orange-500 focus:outline-none focus:border-orange-500 min-w-[140px] max-w-[220px]"
      >
        <span className="flex-1 text-left truncate">{activeEnv?.name ?? 'No environment'}</span>
        <span className="text-slate-500 ml-1">▾</span>
      </button>

      {open && (
        <div className="absolute right-0 top-full mt-1 z-50 bg-slate-800 border border-slate-600 rounded shadow-xl w-56">
          <div className="p-1 border-b border-slate-700">
            <input
              autoFocus={!creating}
              type="text"
              placeholder="Search environments…"
              value={query}
              onChange={e => setQuery(e.target.value)}
              className="w-full bg-slate-700 text-xs text-slate-200 placeholder-slate-500 px-2 py-1 rounded focus:outline-none focus:ring-1 focus:ring-orange-500"
            />
          </div>
          <ul className="max-h-48 overflow-y-auto py-1">
            <li>
              <button
                onClick={() => select(null)}
                className={`w-full text-left px-3 py-1.5 text-xs truncate hover:bg-slate-700 ${
                  !state.activeEnvironmentId ? 'text-orange-400 font-medium' : 'text-slate-400'
                }`}
              >
                No environment
              </button>
            </li>
            {filtered.map(env => (
              <li key={env._id}>
                <button
                  onClick={() => select(env._id)}
                  className={`w-full text-left px-3 py-1.5 text-xs truncate hover:bg-slate-700 ${
                    state.activeEnvironmentId === env._id ? 'text-orange-400 font-medium' : 'text-slate-300'
                  }`}
                >
                  {env.name}
                </button>
              </li>
            ))}
            {state.environments.length === 0 && (
              <li className="px-3 py-2 text-xs text-slate-500 italic">No environments available</li>
            )}
            {state.environments.length > 0 && filtered.length === 0 && (
              <li className="px-3 py-2 text-xs text-slate-500 italic">No match</li>
            )}
          </ul>
          {/* Footer: create new environment */}
          <div className="border-t border-slate-700 p-1">
            {creating ? (
              <div className="flex items-center gap-1 p-1">
                <input
                  autoFocus
                  type="text"
                  value={newName}
                  onChange={e => setNewName(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') createEnv();
                    if (e.key === 'Escape') { setCreating(false); setNewName(''); }
                  }}
                  placeholder="Environment name… (Enter to create)"
                  className="flex-1 bg-slate-700 border border-slate-500 rounded px-2 py-1 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-orange-500"
                />
                <button
                  onClick={() => { setCreating(false); setNewName(''); }}
                  aria-label="Cancel new environment"
                  title="Cancel new environment"
                  className="px-2 py-1 bg-slate-600 hover:bg-slate-500 text-slate-300 text-xs rounded transition-colors"
                >
                  ✕
                </button>
              </div>
            ) : (
              <button
                onClick={() => setCreating(true)}
                className="w-full text-left px-3 py-1.5 text-xs text-orange-400 hover:bg-slate-700 rounded transition-colors"
              >
                + New environment
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

const MIN_SIDEBAR = 160;
const MAX_SIDEBAR = 520;
const DEFAULT_SIDEBAR = 256;
const DEFAULT_CONSOLE_HEIGHT = 240;
const MIN_CONSOLE_PANEL_HEIGHT = 120;
const MAX_CONSOLE_PANEL_HEIGHT = 600;
const MIN_REQUEST_PANEL_HEIGHT = 220;
const MIN_RESPONSE_PANEL_HEIGHT = 160;
const DEFAULT_RESPONSE_PANEL_HEIGHT = 320;
const MIN_REQUEST_PANE_WIDTH = 300;
const MIN_RESPONSE_PANE_WIDTH = 300;
const DEFAULT_REQUEST_SPLIT_WIDTH = 500;

type ServerStatus = 'checking' | 'online' | 'offline' | 'web' | 'token';

// ─── Workspace switch guard modal ────────────────────────────────────────────

function WorkspaceSwitchGuardModal({
  summary,
  onDecide,
}: {
  summary: UnsavedRequestTabSummary;
  onDecide: (d: WorkspaceSwitchDecision) => void;
}) {
  const existingCount = summary.existingDirtyTabIds.length;
  const draftCount = summary.draftDirtyTabIds.length;
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60">
      <div className="bg-slate-900 border border-slate-700 rounded-xl shadow-2xl w-[420px] p-5 space-y-4">
        <h3 className="text-sm font-semibold text-slate-200">Unsaved changes</h3>
        <div className="text-xs text-slate-400 space-y-1.5">
          {existingCount > 0 && (
            <p>
              You have{' '}
              <strong className="text-slate-200">
                {existingCount} unsaved request{existingCount !== 1 ? 's' : ''}
              </strong>{' '}
              in existing collection items.
            </p>
          )}
          {draftCount > 0 && (
            <p className="text-yellow-400/80">
              {draftCount} draft request{draftCount !== 1 ? 's' : ''} will always be lost when switching workspaces.
            </p>
          )}
        </div>
        <div className="flex flex-col gap-2 pt-1">
          {existingCount > 0 && (
            <button
              onClick={() => onDecide('save-and-switch')}
              className="w-full py-2 px-3 rounded text-xs font-medium bg-orange-600 hover:bg-orange-500 text-white transition-colors text-left"
            >
              Save &amp; Switch
              <span className="text-orange-200 font-normal">
                {' '}— save {existingCount} request{existingCount !== 1 ? 's' : ''} then switch
                {draftCount > 0 ? `, ${draftCount} draft${draftCount !== 1 ? 's' : ''} will be lost` : ''}
              </span>
            </button>
          )}
          <button
            onClick={() => onDecide('switch-anyway')}
            className="w-full py-2 px-3 rounded text-xs font-medium bg-slate-700 hover:bg-slate-600 text-slate-200 transition-colors text-left"
          >
            Switch anyway
            <span className="text-slate-400 font-normal"> — discard all unsaved changes</span>
          </button>
          <button
            onClick={() => onDecide('cancel')}
            className="w-full py-2 px-3 rounded text-xs font-medium border border-slate-700 hover:border-slate-600 text-slate-400 hover:text-slate-200 transition-colors"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const { state, dispatch } = useApp();
  useStartupSpecCheck();
  const isBrowserMode = !(window as { electronAPI?: unknown }).electronAPI;
  // ── Theme — derived from settings; systemDark tracks matchMedia for 'system' option
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);
  const settingsTheme: 'dark' | 'light' | 'system' = state.settings.theme ?? 'dark';
  const theme: 'dark' | 'light' =
    settingsTheme === 'light' ? 'light' :
    settingsTheme === 'system' ? (systemDark ? 'dark' : 'light') :
    'dark';
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('appearance');
  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_SIDEBAR);
  const desktopSidebar = useSidebarCollapsed();
  // Phone: the side panel is a drawer, closed unless asked for; the folded state of the desktop layout is left alone.
  const isMobile = useIsMobile();
  // A saved or linked 'capture' view means nothing without the desktop app.
  useEffect(() => { if (state.view === 'capture' && !canCapture()) dispatch({ type: 'SET_VIEW', payload: 'request' }); }, [state.view, dispatch]);
  const [mobilePane, setMobilePane] = useState<MobilePane>('request');
  const [drawerOpen, setDrawerOpen] = useState(() => isMobile && !state.activeTabId);
  const mobileSetCollapsed = useCallback((v: boolean) => setDrawerOpen(!v), []);
  const mobileToggle = useCallback(() => setDrawerOpen(o => !o), []);
  const sidebar = isMobile
    ? { collapsed: !drawerOpen, setCollapsed: mobileSetCollapsed, toggle: mobileToggle }
    : desktopSidebar;
  const [envQuickOpen, setEnvQuickOpen] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [consoleHeight, setConsoleHeight] = useState(() => {
    const saved = Number(localStorage.getItem('apilix_console_panel_height'));
    if (!Number.isFinite(saved) || saved <= 0) return DEFAULT_CONSOLE_HEIGHT;
    return Math.min(MAX_CONSOLE_PANEL_HEIGHT, Math.max(MIN_CONSOLE_PANEL_HEIGHT, saved));
  });
  const [consolePanelMode, setConsolePanelMode] = useState<'console' | 'terminal' | 'agent'>('console');
  const agentAccess = useAgentAccess();
  const [responsePanelHeight, setResponsePanelHeight] = useState(() => {
    const saved = Number(localStorage.getItem('apilix_response_panel_height'));
    return Number.isFinite(saved) && saved > 0 ? saved : DEFAULT_RESPONSE_PANEL_HEIGHT;
  });
  const [requestSplitWidth, setRequestSplitWidth] = useState(() => {
    const saved = Number(localStorage.getItem('apilix_request_split_width'));
    return Number.isFinite(saved) && saved > 0 ? saved : DEFAULT_REQUEST_SPLIT_WIDTH;
  });
  const [urlBarPortalEl, setUrlBarPortalEl] = useState<HTMLElement | null>(null);
  const [dirtyIds, setDirtyIds] = useState<Set<string>>(new Set());
  const [serverStatus, setServerStatus] = useState<ServerStatus>('checking');
  // the saved settings are read after the first render: wait for them, the check may be off
  const latestVersion = useUpdateCheck(!!state.settingsLoaded && state.settings.checkUpdatesAtStart !== false);
  const [cookieManagerOpen, setCookieManagerOpen] = useState(false);
  const [syncConfigured, setSyncConfigured] = useState(false);
  const [syncReadOnly, setSyncReadOnly] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [quickSyncConflictPackage, setQuickSyncConflictPackage] = useState<ConflictPackage | null>(null);
  const [quickSyncConfig, setQuickSyncConfig] = useState<SyncConfig | null>(null);
  const [quickSyncMsg, setQuickSyncMsg] = useState<string>('');
  const [quickSyncStatus, setQuickSyncStatus] = useState<'ok' | 'warning' | 'error' | 'info'>('info');
  const [lastSuccessfulSyncAt, setLastSuccessfulSyncAt] = useState<string | null>(null);
  const [workspaceSwitchGuard, setWorkspaceSwitchGuard] = useState<{
    summary: UnsavedRequestTabSummary;
    resolve: (d: WorkspaceSwitchDecision) => void;
  } | null>(null);
  const [closeGuardOpen, setCloseGuardOpen] = useState(false);
  const closeGuardDirtyCountRef = useRef(0);
  const [pendingSyncConfirm, setPendingSyncConfirm] = useState<{ message: string; resolve: (v: boolean) => void } | null>(null);
  const [pendingEmptyPushConfirm, setPendingEmptyPushConfirm] = useState<{ resolve: (v: boolean) => void } | null>(null);
  const dragging = useRef(false);
  const startX = useRef(0);
  const startWidth = useRef(0);
  const requestSplitRef = useRef<HTMLDivElement>(null);
  const responseDragging = useRef(false);
  const requestHDragging = useRef(false);
  const requestSplitStartX = useRef(0);
  const requestSplitStartWidth = useRef(0);

  const clampResponsePanelHeight = useCallback((value: number) => {
    const totalHeight = requestSplitRef.current?.clientHeight;
    if (!totalHeight || totalHeight <= 0) {
      return Math.max(MIN_RESPONSE_PANEL_HEIGHT, value);
    }
    const maxHeight = Math.max(MIN_RESPONSE_PANEL_HEIGHT, totalHeight - MIN_REQUEST_PANEL_HEIGHT);
    return Math.min(maxHeight, Math.max(MIN_RESPONSE_PANEL_HEIGHT, value));
  }, []);

  const clampRequestSplitWidth = useCallback((value: number) => {
    const totalWidth = requestSplitRef.current?.clientWidth;
    if (!totalWidth || totalWidth <= 0) {
      return Math.max(MIN_REQUEST_PANE_WIDTH, value);
    }
    const maxWidth = Math.max(0, totalWidth - MIN_RESPONSE_PANE_WIDTH);
    const minWidth = Math.min(MIN_REQUEST_PANE_WIDTH, maxWidth);
    return Math.min(maxWidth, Math.max(minWidth, value));
  }, []);

  // ── Theme ──────────────────────────────────────────────────────────────────
  useEffect(() => {
    const html = document.documentElement;
    if (theme === 'light') html.classList.add('light');
    else html.classList.remove('light');
    localStorage.setItem('apilix_theme', theme);
  }, [theme]);

  useEffect(() => {
    localStorage.setItem('apilix_response_panel_height', String(Math.round(responsePanelHeight)));
  }, [responsePanelHeight]);

  useEffect(() => {
    localStorage.setItem('apilix_request_split_width', String(Math.round(requestSplitWidth)));
  }, [requestSplitWidth]);

  useEffect(() => {
    localStorage.setItem('apilix_console_panel_height', String(Math.round(consoleHeight)));
  }, [consoleHeight]);

  const openSettings = useCallback((tab: SettingsTab = 'appearance') => {
    setSettingsInitialTab(tab);
    setSettingsOpen(true);
  }, []);

  // a feature that needs the agent, or the AI, asks for its settings
  useEffect(() => {
    const open = () => openSettings('localAgent');
    const openAi = () => openSettings('ai');
    window.addEventListener(OPEN_LOCAL_AGENT_EVENT, open);
    window.addEventListener(OPEN_AI_SETTINGS_EVENT, openAi);
    return () => { window.removeEventListener(OPEN_LOCAL_AGENT_EVENT, open); window.removeEventListener(OPEN_AI_SETTINGS_EVENT, openAi); };
  }, [openSettings]);

  // Phone: picking a request (or switching tab) shows it, so the drawer closes.
  useEffect(() => { if (isMobile && state.activeTabId) setDrawerOpen(false); }, [isMobile, state.activeTabId]);
  const whatsNewActive = !!state.whatsNew?.active;
  useEffect(() => { if (isMobile && whatsNewActive) setDrawerOpen(false); }, [isMobile, whatsNewActive]);
  const openWhatsNew = useCallback(() => {
    dispatch({ type: 'OPEN_WHATS_NEW', payload: { since: null } });
  }, [dispatch]);
  // The save dialogs belong to the request editor, hidden behind "What's new": the menus of the tabs bring it back.
  useEffect(() => {
    if (!whatsNewActive) return;
    const leave = () => dispatch({ type: 'LEAVE_WHATS_NEW' });
    const events = ['apilix:save', 'apilix:save-as', 'apilix:save-close', 'apilix:save-all'];
    events.forEach(n => document.addEventListener(n, leave));
    return () => events.forEach(n => document.removeEventListener(n, leave));
  }, [whatsNewActive, dispatch]);
  // Help menu of the desktop app
  useEffect(() => (window as { electronAPI?: { onShowWhatsNew?: (cb: () => void) => () => void } }).electronAPI?.onShowWhatsNew?.(openWhatsNew), [openWhatsNew]);
  // Phone: a new tab starts on its request; sending moves to the response.
  useEffect(() => { setMobilePane(state.isLoading ? 'response' : 'request'); }, [state.activeTabId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (state.isLoading) setMobilePane('response'); }, [state.isLoading]);

  const toggleSidebar = sidebar.toggle;
  const sidebarSetCollapsed = sidebar.setCollapsed;
  useEffect(() => {
    const open = () => sidebarSetCollapsed(false);
    document.addEventListener(SHOW_SIDEBAR_EVENT, open);
    return () => document.removeEventListener(SHOW_SIDEBAR_EVENT, open);
  }, [sidebarSetCollapsed]);

  // ── Global keyboard shortcuts ──────────────────────────────────────────────
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (!e.metaKey && !e.ctrlKey) return;
      const target = e.target as HTMLElement;
      const inInput =
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable;

      switch (e.key.toLowerCase()) {
        case 'enter':
          if (state.view !== 'request') break;
          e.preventDefault();
          if (!whatsNewActive) document.dispatchEvent(new CustomEvent('apilix:send')); // no action on a request that is not on screen
          break;
        case 's':
          if (e.shiftKey) {
            if (inInput) return;
            if (!syncConfigured || syncBusy) return;
            e.preventDefault();
            void handleQuickSync();
            break;
          }
          if (state.view !== 'request') break;
          e.preventDefault();
          if (!whatsNewActive) document.dispatchEvent(new CustomEvent('apilix:save'));
          break;
        case 'l':
          if (state.view !== 'request') break;
          e.preventDefault();
          if (!whatsNewActive) document.dispatchEvent(new CustomEvent('apilix:focusUrl'));
          break;
        case 'n':
          if (inInput) return;
          e.preventDefault();
          {
            const newId = generateId();
            const newReq: CollectionItem = {
              id: newId,
              name: 'New Request',
              request: { method: 'GET', url: { raw: '' }, header: [] },
            };
            if (state.collections.length > 0) {
              const firstCol = state.collections[0];
              dispatch({
                type: 'UPDATE_COLLECTION',
                payload: { ...firstCol, item: [...firstCol.item, newReq] },
              });
              dispatch({ type: 'OPEN_TAB', payload: { collectionId: firstCol._id, item: newReq } });
            } else {
              const colId = generateId();
              dispatch({
                type: 'ADD_COLLECTION',
                payload: {
                  _id: colId,
                  info: {
                    name: 'My Requests',
                    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
                  },
                  item: [newReq],
                },
              });
              dispatch({ type: 'OPEN_TAB', payload: { collectionId: colId, item: newReq } });
            }
            dispatch({ type: 'SET_VIEW', payload: 'request' });
          }
          break;
        case 'b':
          if (e.shiftKey || e.altKey) break; // Ctrl+B means nothing in a field here, so it works from the URL bar and the editors too
          e.preventDefault();
          toggleSidebar();
          break;
        case 'e':
          if (inInput) return;
          e.preventDefault();
          sidebarSetCollapsed(false); // the environment list lives in the side panel
          // the environments panel is lazy-loaded: a view change that suspends must run in a transition
          startTransition(() => dispatch({ type: 'SET_VIEW', payload: 'environments' }));
          break;
        case 'm':
          if (e.shiftKey) {
            if (inInput) return;
            e.preventDefault();
            document.dispatchEvent(new CustomEvent('apilix:openWorkspaceManager'));
            break;
          }
          break;
        case 'w':
          if (inInput) return;
          e.preventDefault();
          if (whatsNewActive && (state.view === 'request' || state.view === 'history')) {
            dispatch({ type: 'CLOSE_WHATS_NEW' });
          } else if (state.activeTabId) {
            dispatch({ type: 'CLOSE_TAB', payload: state.activeTabId });
          }
          break;
        case 'k':
          if (!e.shiftKey) break;
          if (inInput) return;
          e.preventDefault();
          openSettings('shortcuts');
          break;
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [state.view, state.activeTabId, whatsNewActive, state.collections, dispatch, syncConfigured, syncBusy, openSettings, toggleSidebar, sidebarSetCollapsed]);

  useEffect(() => {
    function onGuardRequest(e: Event) {
      const detail = (e as CustomEvent<{
        summary: UnsavedRequestTabSummary;
        resolve: (d: WorkspaceSwitchDecision) => void;
      }>).detail;
      setWorkspaceSwitchGuard({ summary: detail.summary, resolve: detail.resolve });
    }
    document.addEventListener('apilix:workspace-switch-guard', onGuardRequest);
    return () => document.removeEventListener('apilix:workspace-switch-guard', onGuardRequest);
  }, []);

  function handleWorkspaceSwitchDecide(decision: WorkspaceSwitchDecision) {
    if (!workspaceSwitchGuard) return;
    workspaceSwitchGuard.resolve(decision);
    setWorkspaceSwitchGuard(null);
  }

  useEffect(() => {
    if (isBrowserMode) return;
    const api = (window as { electronAPI?: { onWillClose?: (cb: () => void) => void; askingBeforeClose?: () => void; respondClose?: (confirmed: boolean) => void } }).electronAPI;
    if (!api?.onWillClose || !api?.respondClose) return;
    api.onWillClose(async () => {
      const summary = await getUnsavedRequestTabSummary();
      if (summary.dirtyTabIds.length === 0) {
        api.respondClose!(true);
        return;
      }
      closeGuardDirtyCountRef.current = summary.dirtyTabIds.length;
      api.askingBeforeClose?.(); // the window is not closed while the user reads the question
      setCloseGuardOpen(true);
    });
  }, [isBrowserMode]);

  function handleCloseGuard(confirmed: boolean) {
    setCloseGuardOpen(false);
    const api = (window as { electronAPI?: { respondClose?: (confirmed: boolean) => void } }).electronAPI;
    api?.respondClose?.(confirmed);
  }

  // the local agent of the web version was chosen, changed or removed: watch the right server
  const [agentVersion, setAgentVersion] = useState(0);
  useEffect(() => onAgentChange(() => setAgentVersion(v => v + 1)), []);

  useEffect(() => {
    // the web version has no server to watch
    if (isWebOnly()) { setServerStatus('web'); return; }
    setServerStatus('checking');
    let cancelled = false;
    async function check() {
      try {
        // with an agent, /health is open to anyone: probe a route that needs the token to tell a stale token apart
        const res = getAgent()
          ? await apiFetch(`${API_BASE}/schedules`, { signal: AbortSignal.timeout(3000) })
          : await fetch(`${API_BASE}/health`, { signal: AbortSignal.timeout(3000) });
        if (!cancelled) setServerStatus(res.ok ? 'online' : res.status === 401 ? 'token' : 'offline');
      } catch {
        if (!cancelled) setServerStatus('offline');
      }
    }
    check();
    const id = setInterval(check, 10000);
    return () => { cancelled = true; clearInterval(id); };
  }, [agentVersion]);

  useEffect(() => {
    let active = true;
    StorageDriver.readSyncConfig(state.activeWorkspaceId)
      .then(cfg => {
        if (!active) return;
        const configured = Boolean(cfg?.provider && cfg?.config && Object.keys(cfg.config).length > 0);
        setSyncConfigured(configured);
        setSyncReadOnly(cfg?.readOnly === true);
        setLastSuccessfulSyncAt(cfg?.metadata?.lastSyncedAt ?? cfg?.lastSynced ?? null);
      })
      .catch(() => {
        if (!active) return;
        setSyncConfigured(false);
        setSyncReadOnly(false);
        setLastSuccessfulSyncAt(null);
      });
    return () => { active = false; };
  }, [isBrowserMode, state.activeWorkspaceId, state.syncConfigVersion]);

  function getCurrentWorkspaceData(): WorkspaceData {
    return workspaceDataForSync(state, state.collections);
  }

  async function loadCurrentSyncConfig(): Promise<SyncConfig | null> {
    const stored = await StorageDriver.readSyncConfig(state.activeWorkspaceId);
    if (!stored?.provider || !stored?.config || Object.keys(stored.config).length === 0) return null;
    return {
      workspaceId: state.activeWorkspaceId,
      provider: stored.provider as SyncConfig['provider'],
      config: stored.config,
      metadata: stored.metadata ?? (stored.lastSynced ? { lastSyncedAt: stored.lastSynced } : undefined),
      syncEnvironments: stored.syncEnvironments !== false,
      syncGlobalVariables: stored.syncGlobalVariables !== false,
      readOnly: stored.readOnly === true ? true : undefined,
      encryptRemote: stored.encryptRemote,
      remotePassphrase: stored.remotePassphrase,
      isShared: stored.isShared,
      sharePolicy: stored.sharePolicy,
      importedEncrypted: stored.importedEncrypted,
    };
  }

  async function persistSyncBase(cfg: SyncConfig, data: WorkspaceData, timestamp: string | null, version: string | null, summary: string): Promise<SyncMetadata> {
    const baseSnapshotId = await SnapshotEngine.createSyncBase(cfg.workspaceId, syncBaseOf(cfg, data), summary);
    const nextMetadata: SyncMetadata = {
      ...(cfg.metadata ?? {}),
      lastSyncedAt: timestamp ?? new Date().toISOString(),
      lastSyncedVersion: version ?? cfg.metadata?.lastSyncedVersion,
      lastMergeBaseSnapshotId: baseSnapshotId,
    };
    await StorageDriver.writeSyncConfig(cfg.workspaceId, cfg.provider, cfg.config, nextMetadata, cfg.readOnly, {
      encryptRemote: cfg.encryptRemote,
      remotePassphrase: cfg.remotePassphrase,
      syncEnvironments: cfg.syncEnvironments,
      syncGlobalVariables: cfg.syncGlobalVariables,
      isShared: cfg.isShared,
      sharePolicy: cfg.sharePolicy,
      importedEncrypted: cfg.importedEncrypted,
    });
    return nextMetadata;
  }

  function setQuickSyncFeedback(message: string, status: 'ok' | 'warning' | 'error' | 'info') {
    setQuickSyncMsg(message);
    setQuickSyncStatus(status);
  }

  async function prepareCollectionsForSync(): Promise<typeof state.collections | null> {
    const summary = await getUnsavedRequestTabSummary();
    if (summary.dirtyTabIds.length === 0) return state.collections;

    const confirmed = await new Promise<boolean>(resolve =>
      setPendingSyncConfirm({ message: buildUnsavedRequestTabsConfirmMessage('sync', summary), resolve })
    );

    if (!confirmed) {
      setQuickSyncFeedback('Sync canceled', 'info');
      return null;
    }

    const result = await saveExistingRequestTabs(summary.existingDirtyTabIds);
    return result.updatedCollections;
  }

  function getQuickSyncTooltip(): string {
    if (quickSyncStatus === 'ok' && lastSuccessfulSyncAt) {
      return `${quickSyncMsg || 'Synced successfully'}\nLast successful sync: ${new Date(lastSuccessfulSyncAt).toLocaleString()}`;
    }
    return quickSyncMsg || 'Ready to sync';
  }

  async function handleQuickSync() {
    if (syncBusy) return;
    setQuickSyncFeedback('', 'info');
    setSyncBusy(true);
    try {
      const syncedCollections = await prepareCollectionsForSync();
      if (!syncedCollections) return;

      const cfg = await loadCurrentSyncConfig();
      if (!cfg) {
        setQuickSyncFeedback('No sync provider configured for this workspace', 'warning');
        return;
      }
      setQuickSyncConfig(cfg);
      let currentCfg = cfg;
      const localData = { ...getCurrentWorkspaceData(), collections: syncedCollections };

      const hasUnpushed = await hasLocalUnpushedChanges(currentCfg, localData);
      const initialPhase = getQuickSyncInitialPhase({
        readOnly: currentCfg.readOnly === true,
        hasLocalUnpushed: hasUnpushed,
        everSynced: !!currentCfg.metadata?.lastSyncedAt,
        hasContent: hasContent(localData),
      });

      if (initialPhase === 'merge-before-push') {
        const pkg = await pullForMerge(currentCfg, localData);
        if (currentCfg.readOnly && pkg.remoteWasEmpty) {
          setQuickSyncFeedback('Remote is empty — nothing to pull', 'info');
          return;
        }
        const mergeAction = getQuickSyncMergeAction({
          conflictCount: pkg.mergeResult.conflicts.length,
          readOnly: currentCfg.readOnly === true,
        });

        if (mergeAction === 'open-merge-review') {
          setQuickSyncConflictPackage(pkg);
          setQuickSyncFeedback('Conflict detected — review merge', 'warning');
          return;
        }

        const mergedData = receiveSynced(pkg.mergeResult.merged, localData);
        await SnapshotEngine.createSnapshot(state.activeWorkspaceId, localData, 'pre-merge backup');

        let pushed = false;
        if (mergeAction === 'apply-merged-and-push') {
          if (mergedData.collections.length === 0) {
            const confirmed = await new Promise<boolean>(resolve =>
              setPendingEmptyPushConfirm({ resolve })
            );
            if (!confirmed) {
              setQuickSyncFeedback('Sync canceled', 'info');
              return;
            }
          }

          if (pkg.remoteVersion) {
            await syncApplyMerged(currentCfg, mergedData, pkg.remoteVersion);
          } else {
            await syncPush(currentCfg, mergedData);
          }
          pushed = true;
        }

        const pushedState = await getRemoteSyncState(currentCfg);
        assertUnchangedSince(state.activeWorkspaceId, localData);
        const meta = await persistSyncBase(
          currentCfg,
          pushed ? mergedData : unsentBase(pkg.remoteData, localData), // not sent: still a local change next time
          pushedState.timestamp,
          pushedState.version,
          pushed
            ? 'sync base after quick-sync pull-then-push'
            : 'sync base after quick-sync pull-merge-local'
        );
        currentCfg = { ...currentCfg, metadata: meta };
        const stored = withCurrentTokens(state.activeWorkspaceId, mergedData);
        dispatch({ type: 'HYDRATE_WORKSPACE', payload: { ...stored, workspaces: state.workspaces, activeWorkspaceId: state.activeWorkspaceId } });
        await StorageDriver.writeWorkspace(currentCfg.workspaceId, stored);
        setLastSuccessfulSyncAt(meta.lastSyncedAt ?? null);
        setQuickSyncFeedback(
          getQuickSyncSuccessMessage({
            readOnly: currentCfg.readOnly === true,
            pulledData: !pkg.remoteWasEmpty,
            pushed,
            remoteEmpty: pkg.remoteWasEmpty,
            usedMergePath: true,
          }) + pendingAfterSync(mergedData),
          'ok'
        );
        return;
      }

      let result: Awaited<ReturnType<typeof syncPullWithMeta>>;
      try {
        result = await syncPullWithMeta(currentCfg, localData);
      } catch (err: unknown) {
        if (err instanceof ConflictError) {
          const pkg = await pullForMerge(currentCfg, localData);
          if (pkg.mergeResult.conflicts.length > 0) {
            setQuickSyncConflictPackage(pkg);
            setQuickSyncFeedback('Conflict detected — review merge', 'warning');
            return;
          }

          const mergedData = receiveSynced(pkg.mergeResult.merged, localData);
          const remoteState = await getRemoteSyncState(currentCfg);
          assertUnchangedSince(state.activeWorkspaceId, localData);
          const meta = await persistSyncBase(
            currentCfg,
            unsentBase(pkg.remoteData, localData), // nothing is sent here
            remoteState.timestamp,
            remoteState.version,
            'sync base after quick-sync conflict auto-merge'
          );
          currentCfg = { ...currentCfg, metadata: meta };
          const stored = withCurrentTokens(state.activeWorkspaceId, mergedData);
          dispatch({ type: 'HYDRATE_WORKSPACE', payload: { ...stored, workspaces: state.workspaces, activeWorkspaceId: state.activeWorkspaceId } });
          await StorageDriver.writeWorkspace(currentCfg.workspaceId, stored);
          setLastSuccessfulSyncAt(meta.lastSyncedAt ?? null);
          setQuickSyncFeedback(
            getQuickSyncSuccessMessage({
              readOnly: currentCfg.readOnly === true,
              pulledData: !pkg.remoteWasEmpty,
              pushed: false,
              remoteEmpty: pkg.remoteWasEmpty,
              usedMergePath: true,
            }) + pendingAfterSync(mergedData),
            'ok'
          );
          return;
        }
        throw err;
      }

      let pulledData = false;
      let remoteEmpty = false;
      let pushed = false;

      if (result.data) {
        assertUnchangedSince(state.activeWorkspaceId, localData);
        pulledData = true;
        const stored = withCurrentTokens(state.activeWorkspaceId, result.data);
        dispatch({ type: 'HYDRATE_WORKSPACE', payload: { ...stored, workspaces: state.workspaces, activeWorkspaceId: state.activeWorkspaceId } });
        await StorageDriver.writeWorkspace(currentCfg.workspaceId, stored);
        const meta = await persistSyncBase(currentCfg, result.data, result.remoteState.timestamp, result.remoteState.version, 'sync base after quick-sync pull');
        currentCfg = { ...currentCfg, metadata: meta };
      } else {
        remoteEmpty = true;
      }

      if (hasUnpushed && !currentCfg.readOnly && remoteEmpty) {
        if (localData.collections.length === 0) {
          const confirmed = await new Promise<boolean>(resolve =>
            setPendingEmptyPushConfirm({ resolve })
          );
          if (!confirmed) {
            setQuickSyncFeedback('Sync canceled', 'info');
            return;
          }
        }

        await syncPush(currentCfg, localData);
        pushed = true;
        const pushedState = await getRemoteSyncState(currentCfg);
        const meta = await persistSyncBase(currentCfg, localData, pushedState.timestamp, pushedState.version, 'sync base after quick-sync pull-empty-then-push');
        currentCfg = { ...currentCfg, metadata: meta };
      }

      setLastSuccessfulSyncAt(currentCfg.metadata?.lastSyncedAt ?? null);
      setQuickSyncFeedback(
        getQuickSyncSuccessMessage({
          readOnly: currentCfg.readOnly === true,
          pulledData,
          pushed,
          remoteEmpty,
          usedMergePath: false,
        }) + (result.data ? pendingAfterSync(result.data) : ''),
        pulledData || pushed ? 'ok' : 'info'
      );
    } catch (err: unknown) {
      setQuickSyncFeedback((err as Error).message, 'error');
    } finally {
      setSyncBusy(false);
    }
  }

  async function handleQuickSyncMergeResolved(resolved: WorkspaceData) {
    if (!quickSyncConflictPackage || !quickSyncConfig) return;
    const currentPackage = quickSyncConflictPackage;
    let currentCfg = quickSyncConfig;
    setQuickSyncConflictPackage(null);
    setSyncBusy(true);
    setQuickSyncFeedback('Applying merge…', 'info');
    try {
      const preMergeLocal = getCurrentWorkspaceData();
      const mergedData = receiveSynced(resolved, preMergeLocal);
      await SnapshotEngine.createSnapshot(state.activeWorkspaceId, preMergeLocal, 'pre-quick-sync-merge backup');

      if (!currentCfg.readOnly) {
        if (currentPackage.remoteVersion) {
          await syncApplyMerged(currentCfg, mergedData, currentPackage.remoteVersion);
        } else {
          await syncPush(currentCfg, mergedData);
        }
      }

      const remoteState = await getRemoteSyncState(currentCfg);
      assertUnchangedSince(state.activeWorkspaceId, preMergeLocal);
      const meta = await persistSyncBase(currentCfg, currentCfg.readOnly ? unsentBase(currentPackage.remoteData, preMergeLocal) : mergedData, remoteState.timestamp, remoteState.version, 'sync base after quick-sync merge apply');
      currentCfg = { ...currentCfg, metadata: meta };
      setQuickSyncConfig(currentCfg);
      setLastSuccessfulSyncAt(meta.lastSyncedAt ?? null);

      const stored = withCurrentTokens(state.activeWorkspaceId, mergedData);
      dispatch({ type: 'HYDRATE_WORKSPACE', payload: { ...stored, workspaces: state.workspaces, activeWorkspaceId: state.activeWorkspaceId } });
      await StorageDriver.writeWorkspace(state.activeWorkspaceId, stored);
      setQuickSyncFeedback((currentCfg.readOnly ? 'Merge applied locally (read-only — remote not updated)' : 'Sync merge applied successfully') + pendingAfterSync(mergedData), 'ok');
    } catch (err: unknown) {
      if (err instanceof StaleVersionError) {
        setQuickSyncFeedback('Remote changed during apply. Rebuilding merge…', 'warning');
        try {
          const rebased = await rebaseAfterStale(currentCfg, resolved, currentPackage.remoteData);
          setQuickSyncConflictPackage(rebased);
          setQuickSyncFeedback('Remote changed during apply. Review updated merge.', 'warning');
        } catch (rebaseErr: unknown) {
          setQuickSyncFeedback((rebaseErr as Error).message, 'error');
        }
      } else {
        setQuickSyncFeedback((err as Error).message, 'error');
      }
    } finally {
      setSyncBusy(false);
    }
  }

  const onHandleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    dragging.current = true;
    startX.current = e.clientX;
    startWidth.current = sidebarWidth;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, [sidebarWidth]);

  const onResponseHandleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    responseDragging.current = true;
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
  }, []);

  const onRequestSplitHandleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    requestHDragging.current = true;
    requestSplitStartX.current = e.clientX;
    requestSplitStartWidth.current = requestSplitWidth;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, [requestSplitWidth]);

  useEffect(() => {
    function onMouseMove(e: MouseEvent) {
      if (dragging.current) {
        const delta = e.clientX - startX.current;
        const next = Math.min(MAX_SIDEBAR, Math.max(MIN_SIDEBAR, startWidth.current + delta));
        setSidebarWidth(next);
      }

      if (responseDragging.current) {
        const rect = requestSplitRef.current?.getBoundingClientRect();
        if (!rect) return;
        const nextHeight = clampResponsePanelHeight(rect.bottom - e.clientY);
        setResponsePanelHeight(nextHeight);
      }

      if (requestHDragging.current) {
        const delta = e.clientX - requestSplitStartX.current;
        const nextWidth = clampRequestSplitWidth(requestSplitStartWidth.current + delta);
        setRequestSplitWidth(nextWidth);
      }
    }
    function onMouseUp() {
      if (dragging.current) dragging.current = false;
      if (responseDragging.current) responseDragging.current = false;
      if (requestHDragging.current) requestHDragging.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    }
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [clampResponsePanelHeight, clampRequestSplitWidth]);

  useEffect(() => {
    function onResize() {
      setResponsePanelHeight(h => clampResponsePanelHeight(h));
      setRequestSplitWidth(w => clampRequestSplitWidth(w));
    }
    window.addEventListener('resize', onResize);
    onResize();
    return () => window.removeEventListener('resize', onResize);
  }, [clampResponsePanelHeight, clampRequestSplitWidth]);

  const quickSyncTooltip = getQuickSyncTooltip();

  return (
    <div className="flex flex-col h-screen bg-slate-950 text-slate-100 overflow-hidden" style={isMobile ? { height: '100dvh' } : undefined}>
      {/* Phone: the navigation bar goes under the content (the row is reversed) */}
      <div className={`flex flex-1 min-h-0 overflow-hidden ${isMobile ? 'flex-col-reverse relative' : ''}`}>
      {/* Activity bar – vertical main menu */}
      <SchedulesSync />
      <OAuthTokenSaver />
      <DomainSeeder />
      <ActivityBar
        settingsTheme={settingsTheme}
        cookieManagerOpen={cookieManagerOpen}
        onToggleCookieManager={() => setCookieManagerOpen(open => !open)}
        onToggleTheme={() => {
          const next = settingsTheme === 'light' ? 'dark' : settingsTheme === 'dark' ? 'system' : 'light';
          dispatch({ type: 'UPDATE_SETTINGS', payload: { theme: next } });
        }}
        onOpenSettings={() => openSettings()}
        onNavigate={() => { if (!isMobile) sidebar.setCollapsed(false); else setDrawerOpen(false); }}
        mobile={isMobile}
        onActiveTap={() => setDrawerOpen(o => !o)}
      />

      {/* Left sidebar – width controlled by drag; folded away with the button in the top bar (Ctrl/Cmd+B) */}
      {/* Kept mounted when folded (hidden with CSS) so the tree keeps its open folders, filter and modals */}
      {isMobile && !sidebar.collapsed && (
        <div className="absolute inset-x-0 top-0 z-30 bg-black/50" style={{ bottom: 'calc(3.5rem + env(safe-area-inset-bottom))' }} onClick={() => setDrawerOpen(false)} data-testid="sidebar-backdrop" aria-hidden="true" />
      )}
      <div
        style={isMobile
          ? { width: 'min(86vw, 340px)', display: sidebar.collapsed ? 'none' : undefined, bottom: 'calc(3.5rem + env(safe-area-inset-bottom))' }
          : { width: sidebarWidth, minWidth: sidebarWidth, display: sidebar.collapsed ? 'none' : undefined }}
        className={isMobile ? 'absolute left-0 top-0 z-40 overflow-hidden shadow-2xl bg-slate-900' : 'shrink-0 h-full overflow-hidden'}
        data-testid="app-sidebar"
        onClick={e => { if (isMobile && (e.target as HTMLElement).closest('[data-open-request]')) setDrawerOpen(false); }}
      >
        <Sidebar />
      </div>

      {/* Resize handle */}
      <div
        onMouseDown={onHandleMouseDown}
        className={`w-0.5 shrink-0 cursor-col-resize bg-slate-700 hover:bg-orange-500 transition-colors ${sidebar.collapsed || isMobile ? 'hidden' : ''}`}
        title="Drag to resize sidebar"
      />

      {/* Main content */}
      <div className="flex-1 flex flex-col overflow-hidden min-w-0">
        {/* Top bar */}
        <div className="flex items-center justify-between gap-2 px-2 sm:px-4 py-2 border-b border-slate-700 bg-slate-900 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <button
              onClick={() => sidebar.toggle()}
              aria-label={sidebar.collapsed ? 'Show side panel' : 'Hide side panel'}
              aria-pressed={!sidebar.collapsed}
              title={`${sidebar.collapsed ? 'Show' : 'Hide'} side panel (${navigator.platform.toUpperCase().startsWith('MAC') ? '⌘' : 'Ctrl+'}B)`}
              className={`p-1 rounded transition-colors ${sidebar.collapsed ? 'text-orange-400 hover:text-orange-300' : 'text-slate-400 hover:text-white'} hover:bg-slate-700`}
            >
              <IconSidebar className="w-4 h-4" />
            </button>
            {syncConfigured && !syncReadOnly && (
              <div className="flex items-center gap-1.5" title={quickSyncTooltip}>
                <button
                  onClick={handleQuickSync}
                  disabled={syncBusy}
                  aria-label={`Sync workspace. Status: ${quickSyncTooltip}`}
                  title={quickSyncTooltip}
                  className={`px-3 py-1 rounded text-xs font-medium border transition-colors focus:outline-none focus:ring-2 focus:ring-orange-500 ${
                    syncBusy
                      ? 'bg-slate-700 border-slate-600 text-slate-400 cursor-not-allowed'
                      : 'bg-orange-600 border-orange-600 text-white hover:bg-orange-500'
                  }`}
                >
                  {syncBusy ? 'Syncing…' : 'Sync'}
                </button>
                <span
                  role="status"
                  aria-label={`Sync status: ${quickSyncTooltip}`}
                  title={quickSyncTooltip}
                  className={`inline-flex w-2.5 h-2.5 rounded-full ${
                    syncBusy ? 'bg-sky-400 animate-pulse' :
                    quickSyncStatus === 'ok' ? 'bg-green-500' :
                    quickSyncStatus === 'warning' ? 'bg-yellow-400' :
                    quickSyncStatus === 'error' ? 'bg-red-500' :
                    'bg-slate-500'
                  }`}
                />
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            <span className="text-slate-500 text-xs hidden sm:inline">Environment:</span>
            <EnvironmentSelector />
            {state.activeEnvironmentId && (
              <button
                onClick={() => setEnvQuickOpen(o => !o)}
                title="Quick view environment variables"
                className={`px-2 py-1 rounded text-xs transition-colors border ${
                  envQuickOpen
                    ? 'bg-orange-600 border-orange-600 text-white'
                    : 'bg-slate-700 border-slate-600 text-slate-400 hover:text-white hover:border-orange-500'
                }`}
              >
                <IconEye className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Tab bar — shown in request and history views */}
        {(state.view === 'request' || state.view === 'history') && <TabBar dirtyIds={dirtyIds} />}

        {whatsNewActive && (state.view === 'request' || state.view === 'history') && <WhatsNewPanel />}

        {/* Content area */}
        {/* RequestBuilder is always mounted to preserve unsaved changes; hidden when not active */}
        <div
          ref={requestSplitRef}
          className={`flex-1 overflow-hidden flex flex-col ${(state.view === 'request' || state.view === 'history') && !whatsNewActive ? '' : 'hidden'}`}
        >
          {!isMobile && (state.settings.requestLayout ?? 'stacked') === 'split' ? (
            <>
              <div ref={setUrlBarPortalEl} className="shrink-0" />
              <div className="flex flex-row flex-1 min-h-0 overflow-hidden">
                <div
                  className="shrink-0 min-w-0 flex flex-col overflow-hidden"
                  style={{ width: clampRequestSplitWidth(requestSplitWidth) }}
                >
                  <RequestBuilder onDirtyChange={setDirtyIds} urlBarPortalTarget={urlBarPortalEl} />
                </div>
                <div
                  onMouseDown={onRequestSplitHandleMouseDown}
                  className="w-0.5 shrink-0 cursor-col-resize bg-slate-700 hover:bg-orange-500 transition-colors"
                  title="Drag to resize panels"
                />
                <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
                  <ResponseViewer />
                </div>
              </div>
            </>
          ) : (
            <>
              {/* Same tree position on phone and desktop: RequestBuilder keeps its unsaved edits when the width crosses the breakpoint. */}
              {isMobile ? <MobilePaneSwitch pane={mobilePane} onChange={setMobilePane} status={state.response?.status ?? null} loading={state.isLoading} /> : null}
              <div className={isMobile ? (mobilePane === 'request' ? 'flex flex-col flex-1 min-h-0 overflow-hidden' : 'hidden') : 'contents'}>
                <RequestBuilder onDirtyChange={setDirtyIds} />
              </div>
              {!isMobile ? (
                <div
                  onMouseDown={onResponseHandleMouseDown}
                  className="h-0.5 shrink-0 cursor-row-resize bg-slate-700 hover:bg-orange-500 transition-colors"
                  title="Drag to resize result panel"
                />
              ) : null}
              <div
                className={isMobile ? (mobilePane === 'response' ? 'flex flex-col flex-1 min-h-0 overflow-hidden' : 'hidden') : 'shrink-0 min-h-0'}
                style={isMobile ? undefined : { height: clampResponsePanelHeight(responsePanelHeight) }}
              >
                <ResponseViewer />
              </div>
            </>
          )}
        </div>
        {/* RunnerPanel is always mounted to preserve form state; hidden when not active */}
        <div className={`flex-1 flex flex-col overflow-hidden ${state.view === 'runner' ? '' : 'hidden'}`}>
          <Suspense fallback={null}>
            <RunnerPanel />
          </Suspense>
        </div>
        {state.view === 'environments' && (
          <div className="flex-1 flex flex-col overflow-hidden">
            <EnvironmentPanel />
          </div>
        )}
        {state.view === 'globals' && (
          <div className="flex-1 flex flex-col overflow-hidden">
            <GlobalVariablesPanel />
          </div>
        )}
        {state.view === 'variables' && (
          <div className="flex-1 flex flex-col overflow-hidden">
            <Suspense fallback={null}>
              <VariableScopeInspector />
            </Suspense>
          </div>
        )}
        {state.view === 'mock' && (
          <div className="flex-1 flex flex-col overflow-hidden">
            <Suspense fallback={null}>
              <RequiresAgent feature="The mock server" why="It is a server that keeps running and answers requests."><MockServerPanel /></RequiresAgent>
            </Suspense>
          </div>
        )}
        {state.view === 'capture' && canCapture() && (
          <div className="flex-1 flex flex-col overflow-hidden">
            <Suspense fallback={null}>
              <BrowserCapturePanel />
            </Suspense>
          </div>
        )}
        {state.view === 'schemas' && (
          <div className="flex-1 flex flex-col overflow-hidden">
            <Suspense fallback={null}>
              <RequiresAgent feature="The schema library" why="Schemas are stored, checked and linked by the server."><SchemaLibraryPanel /></RequiresAgent>
            </Suspense>
          </div>
        )}
        {state.view === 'flows' && (
          <div className="flex-1 flex flex-col overflow-hidden">
            <Suspense fallback={null}>
              <FlowsPanel />
            </Suspense>
          </div>
        )}
        {state.view === 'schedules' && (
          <div className="flex-1 flex flex-col overflow-hidden">
            <Suspense fallback={null}>
              <RequiresAgent feature="Schedules" why="Scheduled runs need a process that keeps running."><SchedulesPanel /></RequiresAgent>
            </Suspense>
          </div>
        )}
        {state.view === 'database' && (
          <div className="flex-1 flex flex-col overflow-hidden">
            <Suspense fallback={null}>
              <RequiresAgent feature="Databases" why="A browser cannot open database connections."><DatabasePanel /></RequiresAgent>
            </Suspense>
          </div>
        )}

        {/* Console panel (above status bar) — always mounted so the BroadcastChannel
            keeps broadcasting to a detached window even when the inline panel is closed */}
        <div style={consoleOpen ? undefined : { display: 'none' }}>
          <ConsolePanel
            height={consoleHeight}
            onHeightChange={setConsoleHeight}
            onClose={() => setConsoleOpen(false)}
            theme={theme}
            mode={consolePanelMode}
            onModeChange={setConsolePanelMode}
          />
        </div>
      </div>
      </div>

      {/* Status bar — full width at bottom */}
      <StatusBar
        onShowWhatsNew={openWhatsNew}
        consoleOpen={consoleOpen}
        onToggleConsole={() => setConsoleOpen(o => !o)}
        logCount={state.consoleLogs.length}
        lastEntry={state.consoleLogs[0] ?? null}
        serverStatus={serverStatus}
        latestVersion={latestVersion}
        terminalSessionActive={state.terminalSession.connected}
        onSwitchToTerminal={() => { setConsoleOpen(true); setConsolePanelMode('terminal'); }}
        onSwitchToAgent={agentAccess.available && agentAccess.enabled
          ? () => { if (consoleOpen && consolePanelMode === 'agent') setConsoleOpen(false); else { setConsoleOpen(true); setConsolePanelMode('agent'); } }
          : undefined}
        agentActive={consoleOpen && consolePanelMode === 'agent'}
      />

      <UpdateNotice latest={latestVersion} raised={agentAccess.available && agentAccess.enabled} />

      {/* Env quick panel */}
      {envQuickOpen && state.activeEnvironmentId && (() => {
        const activeEnv = state.environments.find(e => e._id === state.activeEnvironmentId);
        return activeEnv
          ? <EnvQuickPanel env={activeEnv} onClose={() => setEnvQuickOpen(false)} />
          : null;
      })()}

      {/* Cookie manager modal */}
      {cookieManagerOpen && (
        <Suspense fallback={null}>
          <CookieManagerModal onClose={() => setCookieManagerOpen(false)} />
        </Suspense>
      )}

      {/* App close guard */}
      {closeGuardOpen && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70">
          <div className="bg-slate-900 border border-slate-700 rounded-xl shadow-2xl w-[380px] p-5 space-y-4">
            <h3 className="text-sm font-semibold text-slate-200">Unsaved changes</h3>
            <p className="text-xs text-slate-400">
              You have{' '}
              <strong className="text-slate-200">
                {closeGuardDirtyCountRef.current} unsaved request tab{closeGuardDirtyCountRef.current !== 1 ? 's' : ''}
              </strong>
              . Closing the app will discard all unsaved work.
            </p>
            <div className="flex flex-col gap-2 pt-1">
              <button
                onClick={() => handleCloseGuard(true)}
                className="w-full py-2 px-3 rounded text-xs font-medium bg-red-700 hover:bg-red-600 text-white transition-colors"
              >
                Close anyway
              </button>
              <button
                onClick={() => handleCloseGuard(false)}
                className="w-full py-2 px-3 rounded text-xs font-medium border border-slate-700 hover:border-slate-600 text-slate-400 hover:text-slate-200 transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {workspaceSwitchGuard && (
        <WorkspaceSwitchGuardModal
          summary={workspaceSwitchGuard.summary}
          onDecide={handleWorkspaceSwitchDecide}
        />
      )}

      {quickSyncConflictPackage && (
        <Suspense fallback={null}>
          <ConflictMergeModal
            conflictPackage={quickSyncConflictPackage}
            onResolved={(merged) => handleQuickSyncMergeResolved(merged)}
            onKeepLocal={async () => {
              const pkg = quickSyncConflictPackage;
              setQuickSyncConflictPackage(null);
              setSyncBusy(true);
              try {
                if (quickSyncConfig?.readOnly) { // reviewed: the same conflicts are not asked again
                  const remoteState = await getRemoteSyncState(quickSyncConfig);
                  const meta = await persistSyncBase(quickSyncConfig, unsentBase(pkg.remoteData, getCurrentWorkspaceData()), remoteState.timestamp, remoteState.version, 'sync base after keep-local');
                  setQuickSyncConfig({ ...quickSyncConfig, metadata: meta });
                }
                setQuickSyncFeedback(quickSyncConfig?.readOnly ? 'Kept your version — the remote changes made until now were left out for good' : 'Kept local changes', 'warning');
              } catch (err: unknown) {
                setQuickSyncFeedback((err as Error).message, 'error');
              } finally {
                setSyncBusy(false);
              }
            }}
            onKeepRemote={async () => {
              if (!quickSyncConfig) {
                setQuickSyncConflictPackage(null);
                return;
              }
              setSyncBusy(true);
              try {
                const localData = getCurrentWorkspaceData();
                const result = await syncPullWithMeta(quickSyncConfig, localData, 'keep-remote');
                if (result.data) {
                  await SnapshotEngine.createSnapshot(state.activeWorkspaceId, localData, 'before replacing with the remote version');
                  assertUnchangedSince(state.activeWorkspaceId, localData);
                  const stored = withCurrentTokens(state.activeWorkspaceId, result.data);
                  dispatch({ type: 'HYDRATE_WORKSPACE', payload: { ...stored, workspaces: state.workspaces, activeWorkspaceId: state.activeWorkspaceId } });
                  await StorageDriver.writeWorkspace(state.activeWorkspaceId, stored);
                  const meta = await persistSyncBase(quickSyncConfig, result.data, result.remoteState.timestamp, result.remoteState.version, 'sync base after keep-remote');
                  setQuickSyncConfig({ ...quickSyncConfig, metadata: meta });
                  setLastSuccessfulSyncAt(meta.lastSyncedAt ?? null);
                }
                setQuickSyncFeedback(`Applied remote changes${result.data ? pendingAfterSync(result.data) : ''}`, 'ok');
              } catch (err: unknown) {
                setQuickSyncFeedback((err as Error).message, 'error');
              } finally {
                setSyncBusy(false);
                setQuickSyncConflictPackage(null);
              }
            }}
            onClose={() => setQuickSyncConflictPackage(null)}
          />
        </Suspense>
      )}

      {pendingSyncConfirm && (
        <ConfirmModal
          title="Unsaved changes"
          message={pendingSyncConfirm.message}
          confirmLabel="Save & Sync"
          danger={false}
          onConfirm={() => { setPendingSyncConfirm(null); pendingSyncConfirm.resolve(true); }}
          onCancel={() => { setPendingSyncConfirm(null); pendingSyncConfirm.resolve(false); }}
          zIndex="z-[65]"
        />
      )}

      {pendingEmptyPushConfirm && (
        <ConfirmModal
          title="Push empty workspace"
          message="You are about to push an empty workspace. This will overwrite the remote workspace and may cause data loss. Are you sure you want to continue?"
          confirmLabel="Push anyway"
          danger={true}
          onConfirm={() => { setPendingEmptyPushConfirm(null); pendingEmptyPushConfirm.resolve(true); }}
          onCancel={() => { setPendingEmptyPushConfirm(null); pendingEmptyPushConfirm.resolve(false); }}
          zIndex="z-[65]"
        />
      )}

      <McpBridge dirtyIds={dirtyIds} />

      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsModal onClose={() => setSettingsOpen(false)} initialTab={settingsInitialTab} />
        </Suspense>
      )}
    </div>
  );
}
