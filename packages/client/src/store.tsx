import { APP_VERSION, whatsNewAtStart } from './utils/whatsNew';
import { workspaceDataFromState } from './utils/workspaceDataFromState';
import React, { createContext, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import apilixLogo from './assets/apilix2.svg';
import type { AppState, AppAction, AppSettings, AppCollection, AppEnvironment, CollectionItem, RequestTab, CookieJar, Cookie, MockRoute, MockCollection, Workspace, WorkspaceData, HistoryRequest, SavedRunnerRun, MongoQueryTab, AiKeyStatus, ResponseSchema } from './types';
import { withTlsDefault } from './utils/certificates';
import { keepSettingsSent } from './utils/serverSettings';
import * as StorageDriver from './utils/storageDriver';
import * as SnapshotEngine from './utils/snapshotEngine';
import { API_BASE, aiPutConfig, aiClearConfig } from './api';
import { apiFetch } from './utils/serverAuth';
import { useWebOnly } from './light/useWebOnly';
import { setWebSettings } from './light/webSettings';
import type { PostmanVersion } from './utils/postmanValidator';
import { buildSecretSet } from './utils/secretMask';
import { normalizeGlobalState, mergeGlobalMetaWithValues } from './utils/globalVariables';
import { readFlows } from '@apilix/core/flow-model';
import { readImportedSchemas, addSchema, updateSchema, stripSchemaLinks, stripItemSchemaLinks, setRequestSchemaLinks, withSchemaLinks, loadSchemaRunMode, clampSchemaTimeoutMs, DEFAULT_SCHEMA_TIMEOUT_MS } from './utils/responseSchemas';
import { noteWorkspaceState } from './utils/syncGuard';
import { ensureIds as assignIds } from './utils/loadedShape';
import { quarantineCollection, approveCollection, approveFlow, approveItem, approveRoutes, allReviewed, pendingScripts } from './utils/scriptQuarantine';
import { setItemTagsInTree, withItemTags } from './utils/itemTags';
import { setItemAssertionsInTree, withItemAssertions } from './utils/itemAssertions';
import { forgetLostRuns } from './utils/flowRunHistory';
import { onlyTokensChanged, renewCollections, renewItem } from './utils/oauthTokens';
import { addToHistory, historyModeOf } from './utils/runHistory';
import { createAiConfigPusher } from './utils/aiConfigPush';
import { DEFAULT_AI_SETTINGS, aiDestination, applyAiSettingsPatch, validateAiSettings } from './utils/aiDefaults';

const STORAGE_KEY = 'apilix_persist'; // legacy key — kept for migration only

const ensureIds = (items: CollectionItem[]) => assignIds(items, generateId);

type PersistedTabRef = { id: string; collectionId: string; itemId: string };

type PersistedState = Pick<
  AppState,
  'collections' | 'environments' | 'activeEnvironmentId' | 'collectionVariables' | 'globalVariables' | 'globalVariableMeta' | 'cookieJar' | 'mockCollections' | 'mockRoutes' | 'mockPort' | 'databases' | 'activeDatabaseId'
> & {
  tabSession?: { tabs: PersistedTabRef[]; activeTabId: string | null };
};

function findItemInTree(items: CollectionItem[], id: string): CollectionItem | null {
  for (const item of items) {
    if (item.id === id) return item;
    if (item.item) {
      const found = findItemInTree(item.item, id);
      if (found) return found;
    }
  }
  return null;
}

function loadPersisted(): PersistedState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as PersistedState) : null;
  } catch {
    return null;
  }
}

function normalizeWorkspaceDataShape(data: Partial<WorkspaceData>): WorkspaceData {
  const globals = normalizeGlobalState(data.globalVariables, data.globalVariableMeta);
  return {
    collections: data.collections ?? [],
    environments: data.environments ?? [],
    activeEnvironmentId: data.activeEnvironmentId ?? null,
    databases: data.databases ?? [],
    activeDatabaseId: data.activeDatabaseId ?? null,
    collectionVariables: data.collectionVariables ?? {},
    globalVariables: globals.values,
    globalVariableMeta: globals.meta,
    cookieJar: data.cookieJar ?? {},
    mockCollections: data.mockCollections ?? [],
    mockRoutes: data.mockRoutes ?? [],
    mockPort: data.mockPort ?? 3002,
    responseSchemas: data.responseSchemas ?? [],
    flows: readFlows(data.flows),
  };
}

export const initialState: AppState = {
  // ── Workspace ────────────────────────────────────────────────────────────
  workspaces: [],
  activeWorkspaceId: '',
  storageReady: false,
  syncStatus: {},
  syncConfigVersion: 0,
  // ── Data ─────────────────────────────────────────────────────────────────
  collections: [],
  environments: [],
  activeEnvironmentId: null,
  databases: [],
  activeDatabaseId: null,
  mongoQueryState: {
    collections: [],
    queryTabs: [],
    activeQueryTabId: null,
  },
  consoleLogs: [],
  tabs: [],
  activeTabId: null,
  activeRequest: null,
  response: null,
  isLoading: false,
  view: 'request',
  runnerResults: null,
  isRunning: false,
  collectionVariables: {},
  globalVariables: {},
  globalVariableMeta: {},
  cookieJar: {},
  mockCollections: [],
  mockRoutes: [],
  mockServerRunning: false,
  mockPort: 3002,
  responseSchemas: [],
  flows: [],
  schemaRunMode: 'warn',
  runnerPreselection: null,
  captureEntries: [],
  captureRunning: false,
  captureGeneration: 0,
  requestHistory: [],
  recentRuns: [],
  savedRuns: [],
  runHistory: [],
  runnerLoadedRun: null,
  runnerRerunRequest: null,
  runToSchedule: null,
  terminalSession: {
    connected: false,
    sessionId: null,
    cwd: null,
    shell: null,
    pid: null,
    exitCode: null,
  },
  captureViewState: {
    search: '',
    filterDomain: '',
    filterMethod: 'ALL',
    filterStatus: 'ALL',
    filterResourceType: 'ALL',
    sortKey: 'timestamp',
    sortDirection: 'desc',
  },
  settings: {
    theme: undefined,
    requestTimeout: 30000,
    childRequestMaxDepth: 10,
    followRedirects: true,
    sslVerification: true,
    schemaValidationTimeoutMs: DEFAULT_SCHEMA_TIMEOUT_MS,
    proxyEnabled: false,
    httpProxy: '',
    httpsProxy: '',
    noProxy: '',
    corsAllowedOrigins: '',
    requestLayout: 'stacked' as const,
    cdpChromePath: undefined,
    cdpPort: 9222,
  },
  ai: { settings: DEFAULT_AI_SETTINGS, keyStatus: 'none', inFlight: {}, lastError: null },
};

function removeRequestTab(state: AppState, tabId: string): AppState {
  const idx = state.tabs.findIndex(t => t.id === tabId);
  if (idx === -1) return state;
  const newTabs = state.tabs.filter(t => t.id !== tabId);
  let newActiveTabId = state.activeTabId;
  if (state.activeTabId === tabId) {
    const newIdx = Math.min(idx, newTabs.length - 1);
    newActiveTabId = newTabs[newIdx]?.id ?? null;
  }
  const newActiveTab = newTabs.find(t => t.id === newActiveTabId) ?? null;
  return {
    ...state,
    tabs: newTabs,
    activeTabId: newActiveTabId,
    activeRequest: newActiveTab ? { collectionId: newActiveTab.collectionId, item: newActiveTab.item } : null,
    response: newActiveTab?.response ?? null,
    isLoading: newActiveTab?.isLoading ?? false,
  };
}

/** Actions by which the user goes to a request: the "What's new" tab stays open but gives way to it. */
const SHOWS_REQUEST = new Set<AppAction['type']>([
  'OPEN_TAB', 'PREVIEW_TAB', 'SET_ACTIVE_TAB', 'OPEN_HISTORY_SNAPSHOT', 'OPEN_BLANK_TAB', 'DUPLICATE_TAB', 'LEAVE_WHATS_NEW',
]);

/**
 * Open tabs hold their own copy of the request: refresh it from changed collections, or a later save would write the
 * old content back over the change. The active request is a second copy of the active tab.
 */
function refreshOpenTabs(open: RequestTab[], next: AppState): Pick<AppState, 'tabs' | 'activeRequest'> {
  const tabs = open.map((t) => {
    if (!t.item.id || t.fromHistory) return t; // a tab opened from the history shows that past request
    // the request may have moved to another collection: follow it, or saving the tab would not find it any more
    const own = next.collections.find((c) => c._id === t.collectionId);
    const col = own && findItemInTree(own.item, t.item.id) ? own : next.collections.find((c) => findItemInTree(c.item, t.item.id!));
    const found = col ? findItemInTree(col.item, t.item.id) : null;
    if (!col || !found) return t;
    if (col._id !== t.collectionId) return { ...t, collectionId: col._id, item: found, agentRev: (t.agentRev ?? 0) + 1 };
    return JSON.stringify(found) === JSON.stringify(t.item) ? t : { ...t, item: found, agentRev: (t.agentRev ?? 0) + 1 };
  });
  // variables are looked up through the collection of the active request
  const active = tabs.find((t) => t.id === next.activeTabId);
  const activeRequest = active && next.activeRequest && next.activeRequest.item.id === active.item.id
    ? { collectionId: active.collectionId, item: active.item }
    : next.activeRequest;
  return { tabs, activeRequest };
}

function withoutNames(scope: Record<string, string>, names: string[] | undefined): Record<string, string> {
  if (!names?.length) return scope;
  const gone = new Set(names);
  return Object.fromEntries(Object.entries(scope).filter(([k]) => !gone.has(k)));
}

export function appReducer(state: AppState, action: AppAction): AppState {
  const next = reduce(state, action);
  const news = next.whatsNew;
  if (!news) return next;
  if (SHOWS_REQUEST.has(action.type)) {
    const underPreview = action.type === 'PREVIEW_TAB' && (news.active || !!news.underPreview);
    return { ...next, whatsNew: { since: news.since, active: false, underPreview } };
  }
  if (action.type === 'CLOSE_PREVIEW_TAB' && news.underPreview) {
    // a preview that was kept (promoted, edited) is a tab the user went to
    return { ...next, whatsNew: { since: news.since, active: state.tabs.some(t => t.isPreview) } };
  }
  return next;
}

function reduce(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'OPEN_WHATS_NEW':
      // asked for again while the news of an update are open: keep that list
      return { ...state, whatsNew: { since: action.payload.since ?? state.whatsNew?.since ?? null, active: true }, view: 'request' };

    case 'ACTIVATE_WHATS_NEW':
      return state.whatsNew ? { ...state, whatsNew: { since: state.whatsNew.since, active: true }, view: 'request' } : state;

    case 'CLOSE_WHATS_NEW':
      return { ...state, whatsNew: null };

    case 'ADD_COLLECTION':
      return { ...state, collections: [...state.collections, { ...action.payload, item: ensureIds(action.payload.item) }] };

    case 'UPDATE_COLLECTION':
      return {
        ...state,
        collections: state.collections.map(c =>
          c._id === action.payload._id ? { ...action.payload, item: ensureIds(action.payload.item) } : c
        ),
      };

    case 'REMOVE_COLLECTION': {
      const colId = action.payload;
      const remainingTabs = state.tabs.filter(t => t.collectionId !== colId);
      let newActiveTabId = state.activeTabId;
      if (state.activeTabId) {
        const curTab = state.tabs.find(t => t.id === state.activeTabId);
        if (curTab?.collectionId === colId) {
          newActiveTabId = remainingTabs[0]?.id ?? null;
        }
      }
      const newActiveTab = remainingTabs.find(t => t.id === newActiveTabId) ?? null;
      return {
        ...state,
        collections: state.collections.filter(c => c._id !== colId),
        tabs: remainingTabs,
        activeTabId: newActiveTabId,
        activeRequest: newActiveTab ? { collectionId: newActiveTab.collectionId, item: newActiveTab.item } : null,
        response: newActiveTab?.response ?? null,
      };
    }

    case 'CLEAR_WORKSPACE_COLLECTIONS':
      return {
        ...state,
        collections: [],
        collectionVariables: {},
        tabs: [],
        activeTabId: null,
        activeRequest: null,
        response: null,
        runnerResults: null,
      };

    case 'ADD_ENVIRONMENT':
      return { ...state, environments: [...state.environments, action.payload] };

    case 'REMOVE_ENVIRONMENT':
      return {
        ...state,
        environments: state.environments.filter(e => e._id !== action.payload),
        activeEnvironmentId:
          state.activeEnvironmentId === action.payload ? null : state.activeEnvironmentId,
      };

    case 'UPDATE_ENVIRONMENT':
      return {
        ...state,
        environments: state.environments.map(e =>
          e._id === action.payload._id ? action.payload : e
        ),
      };

    case 'SET_ACTIVE_ENV':
      return { ...state, activeEnvironmentId: action.payload };

    case 'SET_DATABASES':
      return { ...state, databases: action.payload };

    case 'ADD_DATABASE': {
      const newDatabases = [...state.databases, action.payload];
      return {
        ...state,
        databases: newDatabases,
        activeDatabaseId: state.activeDatabaseId || action.payload._id,
      };
    }

    case 'UPDATE_DATABASE':
      return {
        ...state,
        databases: state.databases.map(d =>
          d._id === action.payload._id ? action.payload : d
        ),
      };

    case 'REMOVE_DATABASE': {
      const remaining = state.databases.filter(d => d._id !== action.payload);
      let newActiveId = state.activeDatabaseId;
      if (state.activeDatabaseId === action.payload) {
        newActiveId = remaining.length > 0 ? remaining[0]._id : null;
      }
      return {
        ...state,
        databases: remaining,
        activeDatabaseId: newActiveId,
      };
    }

    case 'SET_ACTIVE_DATABASE':
      return { ...state, activeDatabaseId: action.payload };

    case 'SET_DATABASE_TEST_RESULT':
      return {
        ...state,
        databases: state.databases.map(d =>
          d._id === action.payload.databaseId
            ? {
                ...d,
                testStatus: action.payload.status,
                testError: action.payload.error,
                lastTestedAt: new Date().toISOString(),
              }
            : d
        ),
      };

    case 'SET_MONGO_COLLECTIONS':
      return { ...state, mongoQueryState: { ...state.mongoQueryState, collections: action.payload } };

    case 'OPEN_MONGO_QUERY_TAB': {
      const tab: MongoQueryTab = { ...action.payload, id: generateId() };
      return {
        ...state,
        mongoQueryState: {
          ...state.mongoQueryState,
          queryTabs: [...state.mongoQueryState.queryTabs, tab],
          activeQueryTabId: tab.id,
        },
      };
    }

    case 'CLOSE_MONGO_QUERY_TAB':
      return {
        ...state,
        mongoQueryState: {
          ...state.mongoQueryState,
          queryTabs: state.mongoQueryState.queryTabs.filter(t => t.id !== action.payload),
          activeQueryTabId: state.mongoQueryState.activeQueryTabId === action.payload ? null : state.mongoQueryState.activeQueryTabId,
        },
      };

    case 'SET_ACTIVE_MONGO_QUERY_TAB':
      return { ...state, mongoQueryState: { ...state.mongoQueryState, activeQueryTabId: action.payload } };

    case 'UPDATE_MONGO_QUERY_TAB':
      return {
        ...state,
        mongoQueryState: {
          ...state.mongoQueryState,
          queryTabs: state.mongoQueryState.queryTabs.map(t => t.id === action.payload.id ? action.payload : t),
        },
      };

    case 'SET_MONGO_QUERY_RESULT': {
      const { tabId, result } = action.payload;
      return {
        ...state,
        mongoQueryState: {
          ...state.mongoQueryState,
          queryTabs: state.mongoQueryState.queryTabs.map(t =>
            t.id === tabId ? { ...t, result } : t
          ),
        },
      };
    }

    case 'SET_MONGO_QUERY_LOADING': {
      const { tabId, loading } = action.payload;
      return {
        ...state,
        mongoQueryState: {
          ...state.mongoQueryState,
          queryTabs: state.mongoQueryState.queryTabs.map(t =>
            t.id === tabId ? { ...t, isLoading: loading } : t
          ),
        },
      };
    }

    case 'ADD_MONGO_QUERY_HISTORY': {
      const { tabId, query } = action.payload;
      return {
        ...state,
        mongoQueryState: {
          ...state.mongoQueryState,
          queryTabs: state.mongoQueryState.queryTabs.map(t =>
            t.id === tabId
              ? { ...t, history: [...t.history, { query, timestamp: Date.now() }] }
              : t
          ),
        },
      };
    }

    case 'SET_ACTIVE_REQUEST':
      return { ...state, activeRequest: action.payload, response: null };

    case 'OPEN_TAB': {
      const { collectionId, item, response: openWith } = action.payload;
      const preview = state.tabs.find(t => t.isPreview);
      const baseState = preview ? removeRequestTab(state, preview.id) : state;
      const existing = baseState.tabs.find(
        t => t.collectionId === collectionId && t.item.id === item.id
      );
      if (existing) {
        const response = openWith !== undefined ? openWith : existing.response;
        return {
          ...baseState,
          tabs: openWith !== undefined
            ? baseState.tabs.map(t => (t.id === existing.id ? { ...t, response } : t))
            : baseState.tabs,
          activeTabId: existing.id,
          activeRequest: { collectionId, item: existing.item },
          response,
          isLoading: existing.isLoading,
        };
      }
      const newTab: RequestTab = {
        id: generateId(),
        collectionId,
        item,
        response: openWith ?? null,
        isLoading: false,
      };
      return {
        ...baseState,
        tabs: [...baseState.tabs, newTab],
        activeTabId: newTab.id,
        activeRequest: { collectionId, item },
        response: openWith ?? null,
        isLoading: false,
      };
    }

    case 'PREVIEW_TAB': {
      const { collectionId, item } = action.payload;
      const existing = state.tabs.find(
        t => !t.isPreview && t.collectionId === collectionId && t.item.id === item.id
      );
      if (existing) {
        const preview = state.tabs.find(t => t.isPreview);
        const baseState = preview ? removeRequestTab(state, preview.id) : state;
        return {
          ...baseState,
          activeTabId: existing.id,
          activeRequest: { collectionId, item: existing.item },
          response: existing.response,
          isLoading: existing.isLoading,
        };
      }

      const preview = state.tabs.find(t => t.isPreview);
      const sameRequest = preview?.collectionId === collectionId && preview.item.id === item.id;
      const previewTab: RequestTab = preview
        ? { ...preview, collectionId, item, response: sameRequest ? preview.response : null, isLoading: sameRequest ? preview.isLoading : false }
        : { id: generateId(), collectionId, item, response: null, isLoading: false, isPreview: true };
      return {
        ...state,
        tabs: preview
          ? state.tabs.map(t => t.id === preview.id ? previewTab : t)
          : [...state.tabs, previewTab],
        activeTabId: previewTab.id,
        activeRequest: { collectionId, item },
        response: previewTab.response,
        isLoading: previewTab.isLoading,
      };
    }

    case 'PROMOTE_TAB':
      return {
        ...state,
        tabs: state.tabs.map(t => t.id === action.payload ? { ...t, isPreview: false } : t),
      };

    case 'CLOSE_PREVIEW_TAB': {
      const preview = state.tabs.find(t => t.isPreview);
      return preview ? removeRequestTab(state, preview.id) : state;
    }

    case 'OPEN_HISTORY_SNAPSHOT': {
      const { collectionId, item } = action.payload;
      const newTab: RequestTab = {
        id: generateId(),
        collectionId,
        item,
        response: null,
        isLoading: false,
        fromHistory: true,
      };
      return {
        ...state,
        tabs: [...state.tabs, newTab],
        activeTabId: newTab.id,
        activeRequest: { collectionId, item },
        response: null,
        isLoading: false,
      };
    }

    case 'RESTORE_TAB_SESSION': {
      const restoredTabs: RequestTab[] = [];
      for (const ref of action.payload.tabs) {
        const col = state.collections.find(c => c._id === ref.collectionId);
        if (!col) continue;
        const item = findItemInTree(col.item, ref.itemId);
        if (!item) continue;
        restoredTabs.push({ id: ref.id, collectionId: ref.collectionId, item, response: null, isLoading: false });
      }
      if (restoredTabs.length === 0) return state;
      const activeTab =
        restoredTabs.find(t => t.id === action.payload.activeTabId) ?? restoredTabs[0];
      return {
        ...state,
        tabs: restoredTabs,
        activeTabId: activeTab.id,
        activeRequest: { collectionId: activeTab.collectionId, item: activeTab.item },
        response: null,
        isLoading: false,
      };
    }

    case 'CLOSE_TAB': {
      return removeRequestTab(state, action.payload);
    }

    case 'SET_ACTIVE_TAB': {
      const tab = state.tabs.find(t => t.id === action.payload);
      if (!tab) return state;
      return {
        ...state,
        activeTabId: action.payload,
        activeRequest: { collectionId: tab.collectionId, item: tab.item },
        response: tab.response,
        isLoading: tab.isLoading,
      };
    }

    case 'SET_TAB_RESPONSE': {
      const { tabId, response } = action.payload;
      const updatedTabs = state.tabs.map(t => t.id === tabId ? { ...t, response } : t);
      return {
        ...state,
        tabs: updatedTabs,
        response: state.activeTabId === tabId ? response : state.response,
      };
    }

    case 'SET_TAB_LOADING': {
      const { tabId, loading } = action.payload;
      const updatedTabs = state.tabs.map(t => t.id === tabId ? { ...t, isLoading: loading } : t);
      return {
        ...state,
        tabs: updatedTabs,
        isLoading: state.activeTabId === tabId ? loading : state.isLoading,
      };
    }

    case 'UPDATE_TAB_ITEM': {
      const { tabId, item } = action.payload;
      const updatedTabs = state.tabs.map(t => t.id === tabId ? { ...t, item, isPreview: false } : t);
      return { ...state, tabs: updatedTabs };
    }

    case 'UPDATE_TAB': {
      const { tabId, collectionId, item } = action.payload;
      const updatedTabs = state.tabs.map(t => t.id === tabId ? { ...t, collectionId, item, isPreview: false } : t);
      return { ...state, tabs: updatedTabs };
    }

    case 'OPEN_BLANK_TAB': {
      const newTab: RequestTab = {
        id: generateId(),
        collectionId: '',
        item: {
          id: generateId(),
          name: 'New Request',
          request: { method: 'GET', url: { raw: '' }, header: [] },
        },
        response: null,
        isLoading: false,
      };
      return {
        ...state,
        tabs: [...state.tabs, newTab],
        activeTabId: newTab.id,
        activeRequest: { collectionId: '', item: newTab.item },
        response: null,
        isLoading: false,
      };
    }

    case 'DUPLICATE_TAB': {
      const sourceTab = state.tabs.find(t => t.id === action.payload);
      if (!sourceTab) return state;
      const sourceIdx = state.tabs.findIndex(t => t.id === action.payload);
      const dupItem = JSON.parse(JSON.stringify(sourceTab.item)) as RequestTab['item'];
      const newTab: RequestTab = {
        id: generateId(),
        collectionId: '',
        item: { ...dupItem, id: generateId(), name: `${dupItem.name} (copy)` },
        response: null,
        isLoading: false,
      };
      const newTabs = [...state.tabs];
      newTabs.splice(sourceIdx + 1, 0, newTab);
      return {
        ...state,
        tabs: newTabs,
        activeTabId: newTab.id,
        activeRequest: { collectionId: '', item: newTab.item },
        response: null,
        isLoading: false,
      };
    }

    case 'REORDER_TABS': {
      const ordered = action.payload
        .map(id => state.tabs.find(t => t.id === id))
        .filter((t): t is NonNullable<typeof t> => t !== undefined);
      return { ...state, tabs: ordered };
    }

    case 'REORDER_COLLECTIONS': {
      const ordered = action.payload
        .map(id => state.collections.find(c => c._id === id))
        .filter((c): c is NonNullable<typeof c> => c !== undefined);
      return { ...state, collections: ordered };
    }

    case 'SET_RESPONSE':
      return { ...state, response: action.payload };

    case 'SET_LOADING':
      return { ...state, isLoading: action.payload };

    case 'SET_VIEW':
      return { ...state, view: action.payload };

    case 'SET_RUNNER_RESULTS':
      return { ...state, runnerResults: action.payload };

    case 'SET_RUNNING':
      return { ...state, isRunning: action.payload };

    case 'UPDATE_COLLECTION_VARS':
      return {
        ...state,
        collectionVariables: {
          ...state.collectionVariables,
          [action.payload.collectionId]: {
            ...withoutNames(state.collectionVariables[action.payload.collectionId] || {}, action.payload.removed),
            ...action.payload.vars,
          },
        },
      };

    case 'UPDATE_GLOBAL_VARS': {
      const globalVariables = { ...withoutNames(state.globalVariables, action.removed), ...action.payload };
      return { ...state, globalVariables, globalVariableMeta: mergeGlobalMetaWithValues(globalVariables, state.globalVariableMeta ?? {}) };
    }

    case 'SET_GLOBAL_VARS':
      return {
        ...state,
        globalVariables: action.payload,
        globalVariableMeta: mergeGlobalMetaWithValues(action.payload, state.globalVariableMeta ?? {}),
      };

    case 'SET_GLOBAL_VARS_WITH_META': {
      const globals = normalizeGlobalState(action.payload.values, action.payload.meta);
      return {
        ...state,
        globalVariables: globals.values,
        globalVariableMeta: globals.meta,
      };
    }

    case 'ADD_CONSOLE_LOG': {
      if (action.workspaceId !== undefined && action.workspaceId !== state.activeWorkspaceId) return state;
      const prev = state.consoleLogs;
      const next = prev.length >= 500
        ? [action.payload, ...prev.slice(0, 499)]
        : [action.payload, ...prev];
      return { ...state, consoleLogs: next };
    }

    case 'CLEAR_CONSOLE_LOGS':
      return { ...state, consoleLogs: [] };

    case 'UPSERT_DOMAIN_COOKIES': {
      const { domain, cookies } = action.payload;
      const existing: Cookie[] = state.cookieJar[domain] ? [...state.cookieJar[domain]] : [];
      cookies.forEach(c => {
        const idx = existing.findIndex(e => e.name === c.name);
        if (idx >= 0) existing[idx] = c;
        else existing.push(c);
      });
      return { ...state, cookieJar: { ...state.cookieJar, [domain]: existing } };
    }

    case 'DELETE_COOKIE': {
      const { domain, name } = action.payload;
      const remaining = (state.cookieJar[domain] ?? []).filter(c => c.name !== name);
      const jar: CookieJar = { ...state.cookieJar };
      if (remaining.length === 0) delete jar[domain];
      else jar[domain] = remaining;
      return { ...state, cookieJar: jar };
    }

    case 'CLEAR_DOMAIN_COOKIES': {
      const jar: CookieJar = { ...state.cookieJar };
      delete jar[action.payload];
      return { ...state, cookieJar: jar };
    }

    case 'SET_COOKIE_JAR':
      return { ...state, cookieJar: action.payload };

    case 'FLOW_ADD':
      return state.flows.some(f => f.id === action.payload.id) ? state : { ...state, flows: [...state.flows, action.payload] };

    case 'FLOW_UPDATE':
      return { ...state, flows: state.flows.map(f => (f.id === action.payload.id ? { ...f, ...action.payload.patch, id: f.id } : f)) };

    case 'FLOW_DELETE':
      return { ...state, flows: state.flows.filter(f => f.id !== action.payload) };

    case 'SCHEMA_ADD':
      return { ...state, responseSchemas: addSchema(state.responseSchemas, action.payload) };

    case 'SCHEMA_UPDATE':
      return { ...state, responseSchemas: updateSchema(state.responseSchemas, action.payload.id, action.payload.patch) };

    case 'SCHEMA_DELETE':
      return {
        ...state,
        responseSchemas: state.responseSchemas.filter(s => s.id !== action.payload),
        // Links to a deleted schema would dangle: drop them everywhere.
        collections: state.collections.map(c => ({ ...c, item: stripSchemaLinks(c.item, action.payload) })),
        // ...including the copies held by open tabs and the active request.
        tabs: state.tabs.map(t => stripItemSchemaLinks(t.item, action.payload) === t.item ? t : { ...t, item: stripItemSchemaLinks(t.item, action.payload) }),
        activeRequest: state.activeRequest && stripItemSchemaLinks(state.activeRequest.item, action.payload) !== state.activeRequest.item
          ? { ...state.activeRequest, item: stripItemSchemaLinks(state.activeRequest.item, action.payload) }
          : state.activeRequest,
      };

    case 'SCHEMA_SET_ALL':
      return { ...state, responseSchemas: action.payload };

    case 'SET_SCHEMA_RUN_MODE':
      return { ...state, schemaRunMode: action.payload };

    case 'REQUEST_SET_SCHEMA_LINKS': {
      const { collectionId, requestId, links } = action.payload;
      const collections = state.collections.map(c =>
        c._id === collectionId ? { ...c, item: setRequestSchemaLinks(c.item, requestId, links) } : c
      );
      const col = collections.find(c => c._id === collectionId);
      const updatedItem = col ? findItemInTree(col.item, requestId) : null;
      if (!updatedItem) return state;
      const tabs = state.tabs.map(t => (t.item.id === requestId && t.collectionId === collectionId ? { ...t, item: withSchemaLinks(t.item, links) } : t));
      const activeTab = tabs.find(t => t.id === state.activeTabId);
      return {
        ...state,
        collections,
        tabs,
        activeRequest: state.activeRequest && state.activeRequest.item.id === requestId && state.activeRequest.collectionId === collectionId
          ? { ...state.activeRequest, item: activeTab && activeTab.item.id === requestId ? activeTab.item : withSchemaLinks(state.activeRequest.item, links) }
          : state.activeRequest,
      };
    }

    case 'SAVE_RENEWED_TOKENS': {
      const renewals = action.payload;
      const collections = renewCollections(state.collections, renewals);
      // Open tabs get them too, so saving a tab later does not bring the used token back.
      const renewTab = <T extends { item: CollectionItem }>(t: T): T => {
        const item = renewItem(t.item, renewals);
        return item === t.item ? t : { ...t, item };
      };
      const tabs = state.tabs.map(renewTab);
      const tabsChanged = tabs.some((t, i) => t !== state.tabs[i]);
      // The history can be sent again as well.
      const history = state.requestHistory.map(h => {
        const requestSnapshot = renewItem(h.requestSnapshot, renewals);
        return requestSnapshot === h.requestSnapshot ? h : { ...h, requestSnapshot };
      });
      const historyChanged = history.some((h, i) => h !== state.requestHistory[i]);
      if (collections === state.collections && !tabsChanged && !historyChanged) return state;
      return { ...state, collections, tabs: tabsChanged ? tabs : state.tabs, requestHistory: historyChanged ? history : state.requestHistory, activeRequest: state.activeRequest ? renewTab(state.activeRequest) : state.activeRequest };
    }

    case 'SET_ITEM_TAGS': {
      const { collectionId, itemId, tags } = action.payload;
      const col = state.collections.find(c => c._id === collectionId);
      if (!col) return state;
      const item = setItemTagsInTree(col.item, itemId, tags);
      if (item === col.item) return state;
      // Open tabs get the new tags too, so saving a tab later does not bring the old ones back.
      const retag = <T extends { collectionId: string; item: CollectionItem }>(t: T): T =>
        t.collectionId === collectionId && t.item.id === itemId ? { ...t, item: withItemTags(t.item, tags) } : t;
      return {
        ...state,
        collections: state.collections.map(c => (c._id === collectionId ? { ...c, item } : c)),
        tabs: state.tabs.map(retag),
        activeRequest: state.activeRequest ? retag(state.activeRequest) : state.activeRequest,
      };
    }

    case 'SET_ITEM_ASSERTIONS': {
      const { collectionId, itemId, assertions } = action.payload;
      const col = state.collections.find(c => c._id === collectionId);
      if (!col) return state;
      const item = setItemAssertionsInTree(col.item, itemId, assertions);
      if (item === col.item) return state;
      // Open tabs get them too, so saving a tab later does not bring the old ones back.
      const reassert = <T extends { collectionId: string; item: CollectionItem }>(t: T): T =>
        t.collectionId === collectionId && t.item.id === itemId ? { ...t, item: withItemAssertions(t.item, assertions) } : t;
      return {
        ...state,
        collections: state.collections.map(c => (c._id === collectionId ? { ...c, item } : c)),
        tabs: state.tabs.map(reassert),
        activeRequest: state.activeRequest ? reassert(state.activeRequest) : state.activeRequest,
      };
    }

    case 'ADD_MOCK_COLLECTION':
      return { ...state, mockCollections: [...state.mockCollections, action.payload] };

    case 'UPDATE_MOCK_COLLECTION':
      return { ...state, mockCollections: state.mockCollections.map(c => c.id === action.payload.id ? action.payload : c) };

    case 'DELETE_MOCK_COLLECTION': {
      const colId = action.payload;
      const routesWithoutCol = state.mockRoutes.map(r =>
        r.collectionId === colId ? { ...r, collectionId: undefined } : r
      );
      return { ...state, mockCollections: state.mockCollections.filter(c => c.id !== colId), mockRoutes: routesWithoutCol };
    }

    case 'ADD_MOCK_ROUTE':
      return { ...state, mockRoutes: [...state.mockRoutes, action.payload] };

    case 'UPDATE_MOCK_ROUTE':
      return { ...state, mockRoutes: state.mockRoutes.map(r => r.id === action.payload.id ? action.payload : r) };

    case 'DELETE_MOCK_ROUTE':
      return { ...state, mockRoutes: state.mockRoutes.filter(r => r.id !== action.payload) };

    case 'REORDER_MOCK_ROUTES': {
      const ordered = action.payload
        .map(id => state.mockRoutes.find(r => r.id === id))
        .filter((r): r is MockRoute => r !== undefined);
      return { ...state, mockRoutes: ordered };
    }

    case 'SET_MOCK_ROUTES':
      return { ...state, mockRoutes: action.payload };

    case 'SET_MOCK_SERVER_RUNNING':
      return { ...state, mockServerRunning: action.payload };

    case 'SET_MOCK_PORT':
      return { ...state, mockPort: action.payload };

    case 'SET_RUNNER_PRESELECTION':
      return { ...state, runnerPreselection: action.payload };

    case 'UPDATE_ACTIVE_ENV_VARS': {
      const environmentId = action.environmentId ?? state.activeEnvironmentId;
      if (!environmentId) return state;
      const updatedEnvs = state.environments.map(env => {
        if (env._id !== environmentId) return env;
        // a row switched off was not sent to the script: it stays
        const gone = new Set(action.removed ?? []);
        const updatedValues = env.values.filter(v => !v.enabled || !gone.has(v.key)).map(v => ({
          ...v,
          value: action.payload[v.key] !== undefined ? action.payload[v.key] : v.value,
        }));
        const existingKeys = new Set(updatedValues.map(v => v.key));
        const newEntries = Object.entries(action.payload)
          .filter(([k]) => !existingKeys.has(k))
          .map(([key, value]) => ({ key, value, enabled: true }));
        return { ...env, values: [...updatedValues, ...newEntries] };
      });
      return { ...state, environments: updatedEnvs };
    }

    // ── Workspace actions ────────────────────────────────────────────────────

    case 'SET_STORAGE_READY':
      return { ...state, storageReady: action.payload };

    case 'HYDRATE_WORKSPACE': {
      const { workspaces, activeWorkspaceId, ...data } = action.payload;
      const normalized = normalizeWorkspaceDataShape(data);
      const restoredCollections = (data.collections ?? []).map(col => ({
        ...col,
        item: ensureIds(col.item),
      }));
      const next: AppState = {
        ...state,
        workspaces,
        activeWorkspaceId,
        storageReady: true,
        collections: restoredCollections,
        environments: normalized.environments,
        activeEnvironmentId: normalized.activeEnvironmentId,
        databases: normalized.databases ?? [],
        activeDatabaseId: normalized.activeDatabaseId ?? null,
        mongoQueryState: { collections: [], queryTabs: [], activeQueryTabId: null },
        collectionVariables: normalized.collectionVariables,
        globalVariables: normalized.globalVariables,
        globalVariableMeta: normalized.globalVariableMeta ?? {},
        cookieJar: normalized.cookieJar,
        mockCollections: normalized.mockCollections,
        mockRoutes: normalized.mockRoutes,
        mockPort: normalized.mockPort,
        responseSchemas: normalized.responseSchemas ?? [],
        flows: normalized.flows ?? [],
        terminalSession: { connected: false, sessionId: null, cwd: null, shell: null, pid: null, exitCode: null },
      };
      // a sync replaces the open workspace: its open tabs follow, unsaved edits are kept by the editor
      return activeWorkspaceId === state.activeWorkspaceId ? { ...next, ...refreshOpenTabs(state.tabs, next) } : next;
    }

    case 'CREATE_WORKSPACE':
      return {
        ...state,
        workspaces: [...state.workspaces, action.payload],
        activeWorkspaceId: action.payload.id,
        collections: [],
        environments: [],
        activeEnvironmentId: null,
        databases: [],
        activeDatabaseId: null,
        mongoQueryState: { collections: [], queryTabs: [], activeQueryTabId: null },
        collectionVariables: {},
        globalVariables: {},
        globalVariableMeta: {},
        cookieJar: {},
        mockCollections: [],
        mockRoutes: [],
        mockPort: 3002,
        responseSchemas: [],
        flows: [],
        tabs: [],
        activeTabId: null,
        activeRequest: null,
        response: null,
        consoleLogs: [],
        runnerResults: null,
        isRunning: false,
        view: 'request',
        mockServerRunning: false,
        requestHistory: [],
        recentRuns: [],
        savedRuns: [],
        runHistory: [],
        runnerLoadedRun: null,
        runnerRerunRequest: null,
        runToSchedule: null,
        terminalSession: { connected: false, sessionId: null, cwd: null, shell: null, pid: null, exitCode: null },
      };

    case 'SWITCH_WORKSPACE': {
      const { workspace, data } = action.payload;
      const normalized = normalizeWorkspaceDataShape(data);
      const restoredCollections = (data.collections ?? []).map(col => ({
        ...col,
        item: ensureIds(col.item),
      }));
      return {
        ...state,
        activeWorkspaceId: workspace.id,
        collections: restoredCollections,
        environments: normalized.environments,
        activeEnvironmentId: normalized.activeEnvironmentId,
        databases: normalized.databases ?? [],
        activeDatabaseId: normalized.activeDatabaseId ?? null,
        mongoQueryState: { collections: [], queryTabs: [], activeQueryTabId: null },
        collectionVariables: normalized.collectionVariables,
        globalVariables: normalized.globalVariables,
        globalVariableMeta: normalized.globalVariableMeta ?? {},
        cookieJar: normalized.cookieJar,
        mockCollections: normalized.mockCollections,
        mockRoutes: normalized.mockRoutes,
        mockPort: normalized.mockPort,
        responseSchemas: normalized.responseSchemas ?? [],
        flows: normalized.flows ?? [],
        tabs: [],
        activeTabId: null,
        activeRequest: null,
        response: null,
        consoleLogs: [],
        runnerResults: null,
        isRunning: false,
        view: 'request',
        mockServerRunning: false,
        requestHistory: [],
        recentRuns: [],
        savedRuns: [],
        runHistory: [],
        runnerLoadedRun: null,
        runnerRerunRequest: null,
        runToSchedule: null,
        terminalSession: { connected: false, sessionId: null, cwd: null, shell: null, pid: null, exitCode: null },
      };
    }

    case 'RENAME_WORKSPACE':
      return {
        ...state,
        workspaces: state.workspaces.map(w =>
          w.id === action.payload.id ? { ...w, name: action.payload.name } : w
        ),
      };

    case 'SET_WORKSPACE_COLOR':
      return {
        ...state,
        workspaces: state.workspaces.map(w =>
          w.id === action.payload.id ? { ...w, color: action.payload.color } : w
        ),
      };

    case 'DELETE_WORKSPACE': {
      const { id, fallbackId } = action.payload;
      const remaining = state.workspaces.filter(w => w.id !== id);
      return { ...state, workspaces: remaining, activeWorkspaceId: state.activeWorkspaceId === id ? fallbackId : state.activeWorkspaceId };
    }

    case 'DUPLICATE_WORKSPACE': {
      const { workspace, data } = action.payload;
      const normalized = normalizeWorkspaceDataShape(data);
      const restoredCollections = (data.collections ?? []).map(col => ({
        ...col,
        item: ensureIds(col.item),
      }));
      return {
        ...state,
        workspaces: [...state.workspaces, workspace],
        activeWorkspaceId: workspace.id,
        collections: restoredCollections,
        environments: normalized.environments,
        activeEnvironmentId: normalized.activeEnvironmentId,
        databases: normalized.databases ?? [],
        activeDatabaseId: normalized.activeDatabaseId ?? null,
        mongoQueryState: { collections: [], queryTabs: [], activeQueryTabId: null },
        collectionVariables: normalized.collectionVariables,
        globalVariables: normalized.globalVariables,
        globalVariableMeta: normalized.globalVariableMeta ?? {},
        cookieJar: normalized.cookieJar,
        mockCollections: normalized.mockCollections,
        mockRoutes: normalized.mockRoutes,
        mockPort: normalized.mockPort,
        responseSchemas: normalized.responseSchemas ?? [],
        flows: normalized.flows ?? [],
        tabs: [],
        activeTabId: null,
        activeRequest: null,
        response: null,
        consoleLogs: [],
        runnerResults: null,
        isRunning: false,
        view: 'request',
        mockServerRunning: false,
        requestHistory: [],
        recentRuns: [],
        savedRuns: [],
        runHistory: [],
        runnerLoadedRun: null,
        runnerRerunRequest: null,
        runToSchedule: null,
        terminalSession: { connected: false, sessionId: null, cwd: null, shell: null, pid: null, exitCode: null },
      };
    }

    case 'SET_SYNC_STATUS':
      return {
        ...state,
        syncStatus: { ...state.syncStatus, [action.payload.workspaceId]: action.payload.status },
      };

    case 'BUMP_SYNC_CONFIG_VERSION':
      return { ...state, syncConfigVersion: state.syncConfigVersion + 1 };

    case 'APPROVE_SCRIPTS': {
      const collections = state.collections.map(c => (c._id === action.payload.collectionId ? approveCollection(c) : c));
      // open tabs and the active request hold their own copy of the request
      const owner = state.collections.find(c => c._id === action.payload.collectionId);
      const shown = owner ? pendingScripts(owner, '') : [];
      // a tab of a past or deleted request may hold a script the review did not show: that one keeps waiting
      const enabled = (item: CollectionItem) => (allReviewed(item, shown) ? approveItem(item) : item);
      const tabs = state.tabs.map(t => (t.collectionId === action.payload.collectionId && (t.item.apilixPendingEvent || t.item.request?.mongodb?.apilixPendingScript) && allReviewed(t.item, shown)
        ? { ...t, item: enabled(t.item), scriptsRev: (t.scriptsRev ?? 0) + 1 }
        : t));
      const activeRequest = state.activeRequest && state.activeRequest.collectionId === action.payload.collectionId
        ? { ...state.activeRequest, item: enabled(state.activeRequest.item) }
        : state.activeRequest;
      return { ...state, collections, tabs, activeRequest };
    }

    case 'APPROVE_FLOW_SCRIPTS':
      return { ...state, flows: state.flows.map(f => (action.payload.includes(f.id) ? approveFlow(f) : f)) };

    case 'APPROVE_MOCK_SCRIPTS':
      return { ...state, mockRoutes: approveRoutes(state.mockRoutes) };

    case 'ADD_WORKSPACE_ENTRY':
      // A workspace added to the list without switching to it (what an agent creates or duplicates).
      return { ...state, workspaces: [...state.workspaces, action.payload] };

    case 'APPLY_AGENT_CHANGES': {
      // Same data as a snapshot restore, but the open Mongo tabs and the terminal are left alone.
      const next = appReducer(state, { type: 'RESTORE_SNAPSHOT', payload: action.payload });
      const { tabs, activeRequest } = refreshOpenTabs(state.tabs, next);
      // The selected database connection is not part of what the agent changes: keep it while it still exists.
      const keepDb = state.activeDatabaseId && next.databases.some((d) => d._id === state.activeDatabaseId);
      return { ...next, tabs, activeRequest, activeDatabaseId: keepDb ? state.activeDatabaseId : next.activeDatabaseId, mongoQueryState: state.mongoQueryState, terminalSession: state.terminalSession };
    }

    case 'RESTORE_SNAPSHOT': {
      const data = normalizeWorkspaceDataShape(action.payload);
      const restoredCollections = (data.collections ?? []).map(col => ({
        ...col,
        item: ensureIds(col.item),
      }));
      return {
        ...state,
        collections: restoredCollections,
        environments: data.environments ?? [],
        activeEnvironmentId: data.activeEnvironmentId ?? null,
        databases: data.databases ?? [],
        activeDatabaseId: data.activeDatabaseId ?? null,
        mongoQueryState: { collections: [], queryTabs: [], activeQueryTabId: null },
        collectionVariables: data.collectionVariables ?? {},
        globalVariables: data.globalVariables ?? {},
        globalVariableMeta: data.globalVariableMeta ?? {},
        cookieJar: data.cookieJar ?? {},
        mockCollections: data.mockCollections ?? [],
        mockRoutes: data.mockRoutes ?? [],
        mockPort: data.mockPort ?? 3002,
        responseSchemas: data.responseSchemas ?? [],
        flows: data.flows ?? [],
        terminalSession: { connected: false, sessionId: null, cwd: null, shell: null, pid: null, exitCode: null },
      };
    }

    case 'CAPTURE_ADD_ENTRY': {
      if (action.payload.generation !== state.captureGeneration) return state;
      const existing = state.captureEntries;
      const matchIdx = existing.findIndex(e => e.id === action.payload.entry.id);
      if (matchIdx >= 0) {
        const updated = existing.slice();
        updated[matchIdx] = { ...existing[matchIdx], ...action.payload.entry };
        return { ...state, captureEntries: updated };
      }
      const MAX_CAPTURE_ENTRIES = 5000;
      const appended = existing.length >= MAX_CAPTURE_ENTRIES
        ? [...existing.slice(1), action.payload.entry]
        : [...existing, action.payload.entry];
      return { ...state, captureEntries: appended };
    }

    case 'CAPTURE_UPDATE_ENTRY':
      if (action.payload.generation !== undefined && action.payload.generation !== state.captureGeneration) return state;
      return {
        ...state,
        captureEntries: state.captureEntries.map(e =>
          e.id === action.payload.entry.id ? { ...e, ...action.payload.entry } : e
        ),
      };

    case 'CAPTURE_CLEAR':
      return { ...state, captureEntries: [], captureGeneration: state.captureGeneration + 1 };

    case 'SET_CAPTURE_RUNNING':
      return { ...state, captureRunning: action.payload };

    case 'SET_CAPTURE_VIEW_STATE':
      return {
        ...state,
        captureViewState: {
          ...state.captureViewState,
          ...action.payload,
        },
      };

    case 'SET_SETTINGS':
      return { ...state, settings: action.payload, settingsLoaded: true };

    case 'UPDATE_SETTINGS':
      return { ...state, settings: { ...state.settings, ...action.payload } };

    // AI state is global (like `settings`): HYDRATE_WORKSPACE never touches it, and the API key is never stored here.
    case 'AI_SET_SETTINGS':
      return { ...state, ai: { ...state.ai, settings: applyAiSettingsPatch(state.ai.settings, action.payload) } };

    case 'AI_SET_KEY_STATUS':
      return { ...state, ai: { ...state.ai, keyStatus: action.payload } };

    case 'AI_REQUEST_START':
      return { ...state, ai: { ...state.ai, inFlight: { ...state.ai.inFlight, [action.payload]: true }, lastError: null } };

    case 'AI_REQUEST_DONE':
      return { ...state, ai: { ...state.ai, inFlight: { ...state.ai.inFlight, [action.payload]: false } } };

    case 'AI_REQUEST_FAIL':
      return {
        ...state,
        ai: {
          ...state.ai,
          inFlight: { ...state.ai.inFlight, [action.payload.feature]: false },
          lastError: { code: action.payload.code, message: action.payload.message },
        },
      };

    case 'AI_CLEAR_ERROR':
      return { ...state, ai: { ...state.ai, lastError: null } };

    case 'ADD_REQUEST_HISTORY':
      return {
        ...state,
        requestHistory: [action.payload, ...state.requestHistory].slice(0, 200),
      };

    case 'CLEAR_REQUEST_HISTORY':
      return { ...state, requestHistory: [] };

    case 'SET_REQUEST_HISTORY':
      return { ...state, requestHistory: action.payload.slice(0, 200) };

    case 'CLEAR_TAB_HISTORY_FLAG': {
      const updatedTabs = state.tabs.map(t =>
        t.id === action.payload ? { ...t, fromHistory: false } : t
      );
      return { ...state, tabs: updatedTabs };
    }

    case 'ADD_RECENT_RUN':
      return {
        ...state,
        recentRuns: [action.payload, ...state.recentRuns].slice(0, 5),
        // Complete mode keeps a compact copy, so the unstable-request analysis outlives the 5 recent runs.
        runHistory: historyModeOf(state.settings) === 'full' ? addToHistory(state.runHistory, action.payload) : state.runHistory,
      };

    case 'SET_RUN_HISTORY':
      return { ...state, runHistory: action.payload };

    case 'SET_RECENT_RUNS':
      return { ...state, recentRuns: action.payload };

    case 'SAVE_RUNNER_RUN':
      return { ...state, savedRuns: [action.payload, ...state.savedRuns] };

    case 'UPDATE_SAVED_RUN':
      return { ...state, savedRuns: state.savedRuns.map(r => r.id === action.payload.id ? action.payload : r) };

    case 'DELETE_SAVED_RUN':
      return { ...state, savedRuns: state.savedRuns.filter(r => r.id !== action.payload) };

    case 'SET_SAVED_RUNS':
      return { ...state, savedRuns: action.payload };

    case 'LOAD_RUNNER_RUN':
      return { ...state, runnerLoadedRun: action.payload, view: 'runner' };

    case 'CLEAR_LOADED_RUNNER_RUN':
      return { ...state, runnerLoadedRun: null };

    case 'RERUN_FAILED_REQUESTS':
      return { ...state, runnerRerunRequest: action.payload, view: 'runner' };

    case 'SCHEDULE_RUN':
      return { ...state, runToSchedule: action.payload, view: 'schedules' };

    case 'CLEAR_SCHEDULE_RUN':
      return { ...state, runToSchedule: null };

    case 'CLEAR_RERUN_REQUEST':
      return { ...state, runnerRerunRequest: null };

    // ── Terminal ──────────────────────────────────────────────────────────────────
    case 'TERMINAL_SESSION_STARTED':
      return {
        ...state,
        terminalSession: {
          ...state.terminalSession,
          connected: true,
          sessionId: action.payload.sessionId,
          pid: action.payload.pid,
          cwd: action.payload.cwd,
          shell: action.payload.shell,
          exitCode: null,
        },
      };

    case 'TERMINAL_SESSION_ENDED':
      return {
        ...state,
        terminalSession: {
          ...state.terminalSession,
          connected: false,
          sessionId: null,
          pid: null,
          exitCode: action.payload.exitCode,
        },
      };

    default:
      return state;
  }
}

// ─── Context ──────────────────────────────────────────────────────────────────

interface AppContextValue {
  state: AppState;
  dispatch: React.Dispatch<AppAction>;
  getActiveEnvironment: () => AppEnvironment | null;
  getEnvironmentVars: () => Record<string, string>;
  getCollectionVars: (collectionId: string) => Record<string, string>;
  secretSet: Set<string>;
  /**
   * Store the AI API key (null = remove it). The key lives in storageDriver and a ref, never in
   * `state`. `remember: false` keeps it in memory for this session only.
   */
  saveAiKey: (key: string | null, opts?: { remember?: boolean }) => Promise<void>;
  /** Re-send the AI config to the local server now (it keeps it in memory only). */
  syncAiConfig: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(appReducer, initialState);
  noteWorkspaceState(state);
  // The AI features go through the server: in the web version without a local agent they are off, whatever was saved.
  const webOnly = useWebOnly();
  const exposedState = useMemo(() => (webOnly && state.ai.settings.enabled ? { ...state, ai: { ...state.ai, settings: { ...state.ai.settings, enabled: false } } } : state), [state, webOnly]);
  // Track whether a debounced write is in flight to avoid unnecessary I/O
  const [saveTimer, setSaveTimer] = useState<ReturnType<typeof setTimeout> | null>(null);
  // AI: the API key is intentionally kept out of `state` (which is serialised and shown in devtools).
  const aiKeyRef = useRef<string | null>(null);
  // Destination the key was saved for, and the status it had there. The key is only ever sent
  // to that destination: changing provider/base URL must not make it follow.
  const aiKeyDestRef = useRef<string | null>(null);
  const aiKeyStatusRef = useRef<AiKeyStatus>('none');
  const aiPusherRef = useRef(createAiConfigPusher());
  const [aiLoaded, setAiLoaded] = useState(false);
  const [aiKeyVersion, setAiKeyVersion] = useState(0);
  const latestAiSettingsRef = useRef(initialState.ai.settings);

  // Schema run mode is a per-device preference (not workspace content): kept in localStorage
  // (written by the component that changes it, see saveSchemaRunMode).
  useEffect(() => {
    dispatch({ type: 'SET_SCHEMA_RUN_MODE', payload: loadSchemaRunMode() });
  }, []);

  // ── Async init ───────────────────────────────────────────────────────────
  useEffect(() => {
    async function init() {
      let manifest = await StorageDriver.readManifest();

      // ── Migration: old apilix_persist → Default workspace ────────────────
      if (!manifest) {
        const legacy = loadPersisted();
        if (legacy) {
          const defaultId = generateId();
          const defaultWorkspace: Workspace = {
            id: defaultId,
            name: 'Default',
            createdAt: new Date().toISOString(),
            type: 'local',
          };
          const workspaceData: WorkspaceData = {
            collections: legacy.collections ?? [],
            environments: legacy.environments ?? [],
            activeEnvironmentId: legacy.activeEnvironmentId ?? null,
            databases: legacy.databases ?? [],
            activeDatabaseId: legacy.activeDatabaseId ?? null,
            collectionVariables: legacy.collectionVariables ?? {},
            globalVariables: legacy.globalVariables ?? {},
            globalVariableMeta: legacy.globalVariableMeta ?? {},
            cookieJar: legacy.cookieJar ?? {},
            mockCollections: legacy.mockCollections ?? [],
            mockRoutes: legacy.mockRoutes ?? [],
            mockPort: legacy.mockPort ?? 3002,
          };
          manifest = { workspaces: [defaultWorkspace], activeWorkspaceId: defaultId };
          await StorageDriver.writeManifest(manifest);
          await StorageDriver.writeWorkspace(defaultId, workspaceData);
          try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
        }
      }

      // ── First-ever launch: create Default workspace ───────────────────────
      if (!manifest) {
        const defaultId = generateId();
        const defaultWorkspace: Workspace = {
          id: defaultId,
          name: 'Default',
          createdAt: new Date().toISOString(),
          type: 'local',
        };
        manifest = { workspaces: [defaultWorkspace], activeWorkspaceId: defaultId };
        await StorageDriver.writeManifest(manifest);
      }

      const workspaceData = await StorageDriver.readWorkspace(manifest.activeWorkspaceId);
      dispatch({
        type: 'HYDRATE_WORKSPACE',
        payload: {
          workspaces: manifest.workspaces,
          activeWorkspaceId: manifest.activeWorkspaceId,
          ...(workspaceData ?? {
            collections: [],
            environments: [],
            activeEnvironmentId: null,
            databases: [],
            activeDatabaseId: null,
            collectionVariables: {},
            globalVariables: {},
            globalVariableMeta: {},
            cookieJar: {},
            mockCollections: [],
            mockRoutes: [],
            mockPort: 3002,
          }),
        },
      });

      // Load global settings — fall back to legacy apilix_theme key for migration
      const savedSettings = await StorageDriver.readSettings();
      const legacyTheme = localStorage.getItem('apilix_theme');
      const mergedSettings: AppSettings = withTlsDefault({
        ...initialState.settings,
        ...(savedSettings ?? {}),
      });
      if (!mergedSettings.theme && (legacyTheme === 'dark' || legacyTheme === 'light')) {
        mergedSettings.theme = legacyTheme;
      }
      const news = whatsNewAtStart(savedSettings, APP_VERSION);
      mergedSettings.lastSeenVersion = news.lastSeenVersion;
      dispatch({ type: 'SET_SETTINGS', payload: mergedSettings });
      if (news.showSince) dispatch({ type: 'OPEN_WHATS_NEW', payload: { since: news.showSince } });
      if (mergedSettings.captureViewState) {
        dispatch({ type: 'SET_CAPTURE_VIEW_STATE', payload: mergedSettings.captureViewState });
      }

      // AI config is global and stored apart from settings.json and the workspace files.
      try {
        const aiCfg = await StorageDriver.readAiConfig();
        aiKeyRef.current = aiCfg.apiKey;
        aiKeyDestRef.current = aiCfg.keyDestination;
        aiKeyStatusRef.current = aiCfg.keyStatus;
        if (aiCfg.settings) dispatch({ type: 'AI_SET_SETTINGS', payload: aiCfg.settings });
        dispatch({ type: 'AI_SET_KEY_STATUS', payload: aiCfg.keyStatus });
      } catch {
        // AI is optional: a storage failure must never block app start.
      }
      setAiLoaded(true);
      void StorageDriver.protectLocalCopies();
    }
    init();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  appStateNow.current = state;

  // ── The past runs of flows that are no longer there ──────────────────────
  // when a workspace is opened, not at once: what an agent deleted can still be undone
  const cleaned = useRef('');
  const flowsSeen = useRef<{ id: string; flows: unknown } | null>(null);
  useEffect(() => {
    if (!state.storageReady || !state.activeWorkspaceId || cleaned.current === state.activeWorkspaceId) return;
    if (flowsSeen.current?.id !== state.activeWorkspaceId && flowsSeen.current?.flows === state.flows) return; // those of the workspace that was left
    cleaned.current = state.activeWorkspaceId;
    if (state.flows.length === 0) return; // it may be that the workspace could not be read
    forgetLostRuns(state.activeWorkspaceId, new Set(state.flows.map(f => f.id))).catch(() => { /* the next time */ });
  }, [state.flows, state.activeWorkspaceId, state.storageReady]);
  useEffect(() => { flowsSeen.current = { id: state.activeWorkspaceId, flows: state.flows }; }); // after the one above

  // ── Debounced workspace persistence ──────────────────────────────────────
  const lastSavedRef = useRef<{ id: string; data: WorkspaceData } | null>(null);
  useEffect(() => {
    if (!state.storageReady) return;
    if (saveTimer) clearTimeout(saveTimer);
    const t = setTimeout(async () => {
      const workspaceData: WorkspaceData = workspaceDataFromState(state, state.collections);
      await StorageDriver.writeWorkspace(state.activeWorkspaceId, workspaceData);
      await StorageDriver.writeManifest({ workspaces: state.workspaces, activeWorkspaceId: state.activeWorkspaceId });
      // Create a snapshot for history, but not for renewed OAuth tokens: they would push out those of the user's edits
      const last = lastSavedRef.current;
      lastSavedRef.current = { id: state.activeWorkspaceId, data: workspaceData };
      if (last?.id === state.activeWorkspaceId && onlyTokensChanged(last.data, workspaceData)) return;
      await SnapshotEngine.createSnapshot(state.activeWorkspaceId, workspaceData);
    }, 300);
    setSaveTimer(t);
    return () => clearTimeout(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.collections, state.environments, state.activeEnvironmentId, state.databases, state.activeDatabaseId, state.collectionVariables, state.globalVariables, state.globalVariableMeta, state.cookieJar, state.mockCollections, state.mockRoutes, state.mockPort, state.responseSchemas, state.flows, state.workspaces, state.activeWorkspaceId, state.storageReady]);
  const historyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const historyLoadedWorkspaceRef = useRef<string | null>(null);
  const skipNextHistoryPersistRef = useRef(false);
  // ── Request history: load on workspace change ─────────────────────────────
  useEffect(() => {
    if (!state.storageReady || !state.activeWorkspaceId) return;

    const workspaceId = state.activeWorkspaceId;
    let cancelled = false;
    historyLoadedWorkspaceRef.current = null;
    skipNextHistoryPersistRef.current = true;

    StorageDriver.readRequestHistory(workspaceId)
      .then(entries => {
        if (cancelled || state.activeWorkspaceId !== workspaceId) return;
        dispatch({ type: 'SET_REQUEST_HISTORY', payload: entries ?? [] });
        historyLoadedWorkspaceRef.current = workspaceId;
      })
      .catch(() => {
        if (cancelled || state.activeWorkspaceId !== workspaceId) return;
        dispatch({ type: 'SET_REQUEST_HISTORY', payload: [] });
        historyLoadedWorkspaceRef.current = workspaceId;
      });

    return () => {
      cancelled = true;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.activeWorkspaceId, state.storageReady]);

  // ── Request history: debounced persistence ──────────────────────────────────
  useEffect(() => {
    if (!state.storageReady || !state.activeWorkspaceId) return;
    if (historyLoadedWorkspaceRef.current !== state.activeWorkspaceId) return;
    if (skipNextHistoryPersistRef.current) {
      skipNextHistoryPersistRef.current = false;
      return;
    }
    if (historyTimerRef.current) clearTimeout(historyTimerRef.current);
    historyTimerRef.current = setTimeout(() => {
      void StorageDriver.writeRequestHistory(state.activeWorkspaceId, state.requestHistory).catch(() => {});
    }, 500);
    return () => {
      if (historyTimerRef.current) clearTimeout(historyTimerRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.requestHistory, state.activeWorkspaceId, state.storageReady]);

  // ── Runner recent/saved runs: load on workspace change ────────────────────
  const runnerRunsLoadedWorkspaceRef = useRef<string | null>(null);
  const skipNextRunnerRunsPersistRef = useRef(false);
  const savedRunsSkipRef = useRef(false);
  const runHistorySkipRef = useRef(false);
  useEffect(() => {
    if (!state.storageReady || !state.activeWorkspaceId) return;
    const workspaceId = state.activeWorkspaceId;
    let cancelled = false;
    runnerRunsLoadedWorkspaceRef.current = null;
    skipNextRunnerRunsPersistRef.current = true;
    savedRunsSkipRef.current = true;
    runHistorySkipRef.current = true;
    Promise.all([
      StorageDriver.readRecentRuns(workspaceId),
      StorageDriver.readSavedRuns(workspaceId),
      StorageDriver.readRunHistory(workspaceId),
    ]).then(([recent, saved, history]) => {
      if (cancelled || state.activeWorkspaceId !== workspaceId) return;
      dispatch({ type: 'SET_RECENT_RUNS', payload: recent ?? [] });
      dispatch({ type: 'SET_SAVED_RUNS', payload: saved ?? [] });
      dispatch({ type: 'SET_RUN_HISTORY', payload: history ?? [] });
      runnerRunsLoadedWorkspaceRef.current = workspaceId;
    }).catch(() => {
      if (cancelled || state.activeWorkspaceId !== workspaceId) return;
      dispatch({ type: 'SET_RECENT_RUNS', payload: [] });
      dispatch({ type: 'SET_SAVED_RUNS', payload: [] });
      dispatch({ type: 'SET_RUN_HISTORY', payload: [] });
      runnerRunsLoadedWorkspaceRef.current = workspaceId;
    });
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.activeWorkspaceId, state.storageReady]);

  // ── Runner recent runs: debounced persistence ─────────────────────────────
  const recentRunsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!state.storageReady || !state.activeWorkspaceId) return;
    if (runnerRunsLoadedWorkspaceRef.current !== state.activeWorkspaceId) return;
    if (skipNextRunnerRunsPersistRef.current) {
      skipNextRunnerRunsPersistRef.current = false;
      return;
    }
    if (recentRunsTimerRef.current) clearTimeout(recentRunsTimerRef.current);
    recentRunsTimerRef.current = setTimeout(() => {
      void StorageDriver.writeRecentRuns(state.activeWorkspaceId, state.recentRuns).catch(() => {});
    }, 500);
    return () => {
      if (recentRunsTimerRef.current) clearTimeout(recentRunsTimerRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.recentRuns, state.activeWorkspaceId, state.storageReady]);

  // ── Runner saved runs: debounced persistence ──────────────────────────────
  const savedRunsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!state.storageReady || !state.activeWorkspaceId) return;
    if (runnerRunsLoadedWorkspaceRef.current !== state.activeWorkspaceId) return;
    if (savedRunsSkipRef.current) {
      savedRunsSkipRef.current = false;
      return;
    }
    if (savedRunsTimerRef.current) clearTimeout(savedRunsTimerRef.current);
    savedRunsTimerRef.current = setTimeout(() => {
      void StorageDriver.writeSavedRuns(state.activeWorkspaceId, state.savedRuns).catch(() => {});
    }, 500);
    return () => {
      if (savedRunsTimerRef.current) clearTimeout(savedRunsTimerRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.savedRuns, state.activeWorkspaceId, state.storageReady]);

  // ── Runner run history (complete mode): debounced persistence ─────────────
  const runHistoryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!state.storageReady || !state.activeWorkspaceId) return;
    if (runnerRunsLoadedWorkspaceRef.current !== state.activeWorkspaceId) return;
    if (runHistorySkipRef.current) {
      runHistorySkipRef.current = false;
      return;
    }
    if (runHistoryTimerRef.current) clearTimeout(runHistoryTimerRef.current);
    runHistoryTimerRef.current = setTimeout(() => {
      void StorageDriver.writeRunHistory(state.activeWorkspaceId, state.runHistory).catch(() => {});
    }, 500);
    return () => {
      if (runHistoryTimerRef.current) clearTimeout(runHistoryTimerRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.runHistory, state.activeWorkspaceId, state.storageReady]);

  // ── Tab session: restore on workspace change ──────────────────────────────
  const tabSessionLoadedWorkspaceRef = useRef<string | null>(null);
  const skipNextTabSessionSaveRef = useRef(false);
  useEffect(() => {
    if (!state.storageReady || !state.activeWorkspaceId) return;
    const workspaceId = state.activeWorkspaceId;
    let cancelled = false;
    // Capture setting value synchronously before the async boundary to avoid
    // reading a stale closure snapshot inside the .then() callback.
    const shouldRestore = state.settings.restoreTabsOnSwitch;
    tabSessionLoadedWorkspaceRef.current = null;
    skipNextTabSessionSaveRef.current = true;

    StorageDriver.readTabSession(workspaceId)
      .then(session => {
        if (cancelled || state.activeWorkspaceId !== workspaceId) return;
        if (session && session.tabs.length > 0 && shouldRestore) {
          dispatch({ type: 'RESTORE_TAB_SESSION', payload: session });
        }
        tabSessionLoadedWorkspaceRef.current = workspaceId;
      })
      .catch(() => {
        if (cancelled || state.activeWorkspaceId !== workspaceId) return;
        tabSessionLoadedWorkspaceRef.current = workspaceId;
      });

    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.activeWorkspaceId, state.storageReady]);

  // ── Tab session: debounced persistence ────────────────────────────────────
  const tabSessionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!state.storageReady || !state.activeWorkspaceId) return;
    if (tabSessionLoadedWorkspaceRef.current !== state.activeWorkspaceId) return;
    if (skipNextTabSessionSaveRef.current) {
      skipNextTabSessionSaveRef.current = false;
      return;
    }
    const session: StorageDriver.PersistedTabSession = {
      tabs: state.tabs
        .filter(t => !!t.collectionId && !t.fromHistory && !t.isPreview && !!t.item.id)
        .map(t => ({ id: t.id, collectionId: t.collectionId, itemId: t.item.id as string })),
      activeTabId: state.activeTabId,
    };
    if (tabSessionTimerRef.current) clearTimeout(tabSessionTimerRef.current);
    tabSessionTimerRef.current = setTimeout(() => {
      void StorageDriver.writeTabSession(state.activeWorkspaceId, session).catch(() => {});
    }, 500);
    return () => {
      if (tabSessionTimerRef.current) clearTimeout(tabSessionTimerRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.tabs, state.activeTabId, state.activeWorkspaceId, state.storageReady]);

  // ── Debounced settings persistence ───────────────────────────────────────
  const settingsSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!state.storageReady) return;
    if (settingsSaveTimerRef.current) clearTimeout(settingsSaveTimerRef.current);
    settingsSaveTimerRef.current = setTimeout(() => {
      // the capture view lives in its own state: the copy in the settings is the one read at start
      StorageDriver.writeSettings({ ...state.settings, captureViewState: latestCaptureViewStateRef.current });
    }, 300);
    return () => {
      if (settingsSaveTimerRef.current) clearTimeout(settingsSaveTimerRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.settings, state.storageReady]);

  // ── Debounced captureViewState persistence ───────────────────────────────
  // Refs ensure the timer callback always reads the current values at fire
  // time, not the stale closure from when the timer was scheduled.
  const captureViewSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestSettingsRef = useRef(state.settings);
  const latestCaptureViewStateRef = useRef(state.captureViewState);
  latestSettingsRef.current = state.settings;
  latestCaptureViewStateRef.current = state.captureViewState;
  useEffect(() => {
    if (!state.storageReady) return;
    if (captureViewSaveTimerRef.current) clearTimeout(captureViewSaveTimerRef.current);
    captureViewSaveTimerRef.current = setTimeout(() => {
      StorageDriver.writeSettings({ ...latestSettingsRef.current, captureViewState: latestCaptureViewStateRef.current });
    }, 500);
    return () => {
      if (captureViewSaveTimerRef.current) clearTimeout(captureViewSaveTimerRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.captureViewState, state.storageReady]);

  // ── Push proxy + CORS settings to the local API server ───────────────────
  useEffect(() => {
    if (!state.storageReady) return;
    const { proxyEnabled, httpProxy, httpsProxy, noProxy, corsAllowedOrigins,
            requestTimeout, followRedirects, sslVerification, tlsExceptions, customCAs, clientCertificates, schemaValidationTimeoutMs, childRequestMaxDepth } = state.settings;
    setWebSettings({ requestTimeout: requestTimeout ?? 30000, childRequestMaxDepth: childRequestMaxDepth ?? 10 }); // the web version has no server to send them to
    if (webOnly) return;
    return keepSettingsSent({
        proxy: { enabled: proxyEnabled ?? false, httpProxy: httpProxy ?? '', httpsProxy: httpsProxy ?? '', noProxy: noProxy ?? '' },
        cors: { allowedOrigins: corsAllowedOrigins ?? '' },
        requests: { timeout: requestTimeout ?? 30000, followRedirects: followRedirects !== false, sslVerification: sslVerification !== false, tlsExceptions: tlsExceptions ?? [], customCAs: customCAs ?? '', clientCertificates: clientCertificates ?? [], childRequestMaxDepth: childRequestMaxDepth ?? 10 },
        schemas: { validationTimeoutMs: clampSchemaTimeoutMs(schemaValidationTimeoutMs) },
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.settings.proxyEnabled, state.settings.httpProxy, state.settings.httpsProxy, state.settings.noProxy,
      state.settings.corsAllowedOrigins, state.settings.requestTimeout, state.settings.followRedirects,
      state.settings.sslVerification, state.settings.tlsExceptions, state.settings.customCAs, state.settings.clientCertificates, state.settings.schemaValidationTimeoutMs, state.settings.childRequestMaxDepth, state.storageReady,
      webOnly /* the agent was just chosen or removed: send it the settings */]);

  // ── AI configuration ─────────────────────────────────────────────────────
  latestAiSettingsRef.current = state.ai.settings;

  // Persist non-secret AI settings (the key is written only by saveAiKey).
  useEffect(() => {
    if (!aiLoaded) return;
    const t = setTimeout(() => {
      StorageDriver.writeAiConfig(state.ai.settings, undefined, { remember: true }).catch(() => { /* ignore */ });
    }, 300);
    return () => clearTimeout(t);
  }, [state.ai.settings, aiLoaded]);

  /** The key to send for `settings`: undefined (keep/clear server-side) when it belongs to another destination. */
  function aiKeyFor(settings: AppState['ai']['settings']): string | null | undefined {
    const key = aiKeyRef.current;
    if (key === null) return null;
    return aiKeyDestRef.current === aiDestination(settings) ? key : undefined;
  }

  // A key saved for another destination is not usable here: ask for it again instead of sending it.
  useEffect(() => {
    if (!aiLoaded || aiKeyRef.current === null) return;
    const bound = aiKeyDestRef.current === aiDestination(state.ai.settings);
    dispatch({ type: 'AI_SET_KEY_STATUS', payload: bound ? aiKeyStatusRef.current : 'needs-reentry' });
  }, [state.ai.settings, aiLoaded, aiKeyVersion]);

  // Push AI config to the local server. Disabled (or invalid) config clears it server-side,
  // so nothing can reach a provider while the feature is off.
  useEffect(() => {
    if (!aiLoaded) return;
    // No agent: there is no server to send it to. Choosing one runs this again.
    if (webOnly) return;
    // Serialized, superseding and retried with backoff (see utils/aiConfigPush.ts).
    return aiPusherRef.current.push(() => sendAiConfig(state.ai.settings));
  }, [state.ai.settings, aiLoaded, aiKeyVersion, webOnly]);

  function sendAiConfig(settings: AppState['ai']['settings']): Promise<unknown> {
    return settings.enabled && validateAiSettings(settings) === null
      ? aiPutConfig(settings, aiKeyFor(settings))
      : aiClearConfig();
  }

  /** Re-send the current config now (the server keeps it in memory and may have restarted). */
  async function syncAiConfig(): Promise<void> {
    await aiPusherRef.current.flush(() => sendAiConfig(latestAiSettingsRef.current));
  }

  async function saveAiKey(key: string | null, opts?: { remember?: boolean }): Promise<void> {
    const trimmed = key === null ? null : key.trim();
    const value = trimmed === '' ? null : trimmed;
    const status = await StorageDriver.writeAiConfig(latestAiSettingsRef.current, value, { remember: opts?.remember !== false });
    aiKeyRef.current = value;
    aiKeyDestRef.current = value === null ? null : aiDestination(latestAiSettingsRef.current);
    aiKeyStatusRef.current = value === null ? 'none' : status;
    dispatch({ type: 'AI_SET_KEY_STATUS', payload: aiKeyStatusRef.current });
    // Push to the server right away so a "Test" clicked next never races the effect below.
    const settings = latestAiSettingsRef.current;
    if (settings.enabled && validateAiSettings(settings) === null) {
      try { await syncAiConfig(); } catch { /* the push effect retries */ }
    }
    setAiKeyVersion(v => v + 1);
  }

  function getActiveEnvironment(): AppEnvironment | null {
    if (!state.activeEnvironmentId) return null;
    return state.environments.find(e => e._id === state.activeEnvironmentId) ?? null;
  }

  function getEnvironmentVars(): Record<string, string> {
    const env = getActiveEnvironment();
    if (!env) return {};
    const vars: Record<string, string> = {};
    env.values.forEach(v => {
      if (v.enabled) vars[v.key] = v.value;
    });
    return vars;
  }

  function getCollectionVars(collectionId: string): Record<string, string> {
    return state.collectionVariables[collectionId] || {};
  }

  const secretSet = useMemo(
    () => buildSecretSet(state.environments, state.activeEnvironmentId, state.globalVariables, state.globalVariableMeta ?? {}),
    [state.environments, state.activeEnvironmentId, state.globalVariables, state.globalVariableMeta],
  );

  // Show a simple loading screen until storage has been read from disk
  if (!state.storageReady) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100vh', background: '#020617', userSelect: 'none' }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 24 }}>
          <div style={{ fontSize: 28, fontWeight: 700, letterSpacing: '-0.5px', color: '#f1f5f9', fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif' }}>
            API<span style={{ color: '#f97316' }}>LIX</span>
          </div>
          <div style={{
            width: 32, height: 32,
            border: '2px solid #1e293b',
            borderTopColor: '#f97316',
            borderRadius: '50%',
            animation: 'apilix-spin 0.8s linear infinite',
          }} />
        </div>
        <style>{`@keyframes apilix-spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    );
  }

  return (
    <AppContext.Provider value={{ state: exposedState, dispatch, getActiveEnvironment, getEnvironmentVars, getCollectionVars, secretSet, saveAiKey, syncAiConfig }}>
      {children}
    </AppContext.Provider>
  );
}

/** Connections of Settings -> Databases, or none outside the provider (autocomplete only needs them as a hint). */
export function useDatabases(): Array<{ id: string; name: string; type: string }> {
  const ctx = useContext(AppContext);
  const databases = ctx?.state.databases;
  return useMemo(() => (databases ?? []).map(d => ({ id: d._id, name: d.name, type: d.type })), [databases]);
}

/** The state as it is now, for what goes on after its page was left (the run of a flow). */
export const appStateNow: { current: AppState | null } = { current: null };

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function generateId(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export interface CollectionParseResult {
  collection: AppCollection;
  /** Response schemas carried by the file's `apilix.schemas` extension (sanitised). */
  schemas: ResponseSchema[];
  version: PostmanVersion;
  validationWarnings: string[];
}

export async function parseCollectionFile(json: unknown): Promise<CollectionParseResult> {
  const obj = json as Record<string, unknown>;
  if (!obj || typeof obj !== 'object' || !obj.info || !Array.isArray(obj.item)) {
    throw new Error('Invalid Postman Collection JSON: expected an object with "info" and "item" properties.');
  }
  const { validatePostmanCollection } = await import('./utils/postmanValidator');
  const { version, valid, errors } = validatePostmanCollection(json);
  if (!valid && errors.length > 0) {
    // Hard-fail only if the top-level structure is wrong; otherwise warn.
    const fatal = errors.some(e => e.startsWith('root:'));
    if (fatal) {
      throw new Error(`Postman Collection v${version} validation failed:\n• ${errors.join('\n• ')}`);
    }
  }
  const col = json as AppCollection;
  // `apilix.schemas` moves to the workspace registry; the collection keeps no copy.
  const schemas = readImportedSchemas(col.apilix);
  const { apilix, ...rest } = col;
  const otherExt = apilix ? Object.fromEntries(Object.entries(apilix).filter(([k]) => k !== 'schemas')) : {};
  return {
    // the scripts of a file wait for the user's review before they can run
    collection: quarantineCollection({ ...rest, ...(Object.keys(otherExt).length > 0 ? { apilix: otherExt } : {}), _id: generateId() }),
    schemas,
    version,
    validationWarnings: valid ? [] : errors,
  };
}

export function parseEnvironmentFile(json: unknown): AppEnvironment {
  const env = json as AppEnvironment;
  if (!env.name || !Array.isArray(env.values)) {
    throw new Error('Not a valid environment: expected JSON with a name and a values array');
  }
  return {
    ...env,
    _id: generateId(),
    values: env.values
      .filter(v => v.key != null && String(v.key).trim() !== '')
      // Postman flags a secret with its type; the app (encryption, masking, scripts) reads `secret`
      .map(v => ({ ...v, key: String(v.key).trim(), ...(v.type === 'secret' && v.secret !== false ? { secret: true } : {}) })),
  };
}
