import { vi, describe, it, expect } from 'vitest';

// Mock modules that access browser globals (window.*) at import time.
vi.mock('./api', () => ({ API_BASE: '/api', executeRequest: vi.fn() }));
vi.mock('./utils/storageDriver', () => ({}));
vi.mock('./utils/snapshotEngine', () => ({}));

import { appReducer, initialState, parseEnvironmentFile } from './store';
import type { AppState, HistoryRequest, CollectionItem, Workspace, WorkspaceData, SavedRunnerRun } from './types';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function makeEntry(id: string): HistoryRequest {
  return {
    id,
    timestamp: Date.now(),
    method: 'GET',
    url: 'https://example.com/api',
    collectionId: 'col1',
    itemId: 'item1',
    requestSnapshot: { id: 'item1', name: 'Test' } as CollectionItem,
    statusCode: 200,
    statusText: 'OK',
    responseTime: 100,
    error: null,
  };
}

function makeItem(id: string): CollectionItem {
  return { id, name: 'Test', request: { method: 'GET', url: 'https://example.com' } };
}

const workspace: Workspace = {
  id: 'w-new',
  name: 'New Workspace',
  createdAt: '2026-01-01T00:00:00Z',
  type: 'local',
};

const emptyWorkspaceData: WorkspaceData = {
  collections: [],
  environments: [],
  activeEnvironmentId: null,
  collectionVariables: {},
  globalVariables: {},
  cookieJar: {},
  mockCollections: [],
  mockRoutes: [],
  mockPort: 3002,
};

/** State with two history entries already present. */
function stateWithHistory(): AppState {
  return { ...initialState, requestHistory: [makeEntry('h1'), makeEntry('h2')] };
}

describe('preview tabs', () => {
  it('reuses the preview tab and replaces its request', () => {
    const first = makeItem('first');
    const second = makeItem('second');
    const opened = appReducer(initialState, {
      type: 'PREVIEW_TAB', payload: { collectionId: 'col1', item: first },
    });
    const previewId = opened.activeTabId;
    const updated = appReducer(opened, {
      type: 'PREVIEW_TAB', payload: { collectionId: 'col2', item: second },
    });

    expect(updated.tabs).toHaveLength(1);
    expect(updated.tabs[0].id).toBe(previewId);
    expect(updated.tabs[0].isPreview).toBe(true);
    expect(updated.tabs[0].collectionId).toBe('col2');
    expect(updated.tabs[0].item).toBe(second);
    expect(updated.activeRequest?.item).toBe(second);
  });

  it('activates an existing normal tab instead of previewing it', () => {
    const item = makeItem('existing');
    const normal = appReducer(initialState, {
      type: 'OPEN_TAB', payload: { collectionId: 'col1', item },
    });
    const withPreview = appReducer(normal, {
      type: 'PREVIEW_TAB', payload: { collectionId: 'col1', item: makeItem('other') },
    });
    const next = appReducer(withPreview, {
      type: 'PREVIEW_TAB', payload: { collectionId: 'col1', item },
    });

    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0].isPreview).toBeUndefined();
    expect(next.activeTabId).toBe(normal.activeTabId);
  });

  it('closes the preview and opens a normal tab when a result is clicked', () => {
    const item = makeItem('clicked');
    const preview = appReducer(initialState, {
      type: 'PREVIEW_TAB', payload: { collectionId: 'col1', item },
    });
    const next = appReducer(preview, {
      type: 'OPEN_TAB', payload: { collectionId: 'col1', item },
    });

    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0].isPreview).toBeUndefined();
    expect(next.activeTabId).not.toBe(preview.activeTabId);
  });

  it('closes the preview and restores the previously active tab', () => {
    const normal = appReducer(initialState, {
      type: 'OPEN_TAB', payload: { collectionId: 'col1', item: makeItem('normal') },
    });
    const preview = appReducer(normal, {
      type: 'PREVIEW_TAB', payload: { collectionId: 'col1', item: makeItem('preview') },
    });
    const next = appReducer(preview, { type: 'CLOSE_PREVIEW_TAB' });

    expect(next.tabs).toHaveLength(1);
    expect(next.activeTabId).toBe(normal.activeTabId);
    expect(next.activeRequest?.item.id).toBe('normal');
  });

  it('promotes a preview when its request is edited', () => {
    const preview = appReducer(initialState, {
      type: 'PREVIEW_TAB', payload: { collectionId: 'col1', item: makeItem('preview') },
    });
    const next = appReducer(preview, {
      type: 'UPDATE_TAB_ITEM',
      payload: { tabId: preview.activeTabId!, item: makeItem('edited') },
    });

    expect(next.tabs[0].isPreview).toBe(false);
  });
});

// ─── ADD_REQUEST_HISTORY ──────────────────────────────────────────────────────

describe('ADD_REQUEST_HISTORY', () => {
  it('prepends an entry to an empty list', () => {
    const e = makeEntry('a');
    const next = appReducer(initialState, { type: 'ADD_REQUEST_HISTORY', payload: e });
    expect(next.requestHistory).toHaveLength(1);
    expect(next.requestHistory[0].id).toBe('a');
  });

  it('prepends so the newest entry comes first', () => {
    const s = { ...initialState, requestHistory: [makeEntry('old')] };
    const next = appReducer(s, { type: 'ADD_REQUEST_HISTORY', payload: makeEntry('new') });
    expect(next.requestHistory[0].id).toBe('new');
    expect(next.requestHistory[1].id).toBe('old');
  });

  it('caps the list at 200 entries, dropping the oldest', () => {
    const full: AppState = {
      ...initialState,
      // newest-first order: e0 is at index 0 (newest), e199 is at index 199 (oldest)
      requestHistory: Array.from({ length: 200 }, (_, i) => makeEntry(`e${i}`)),
    };
    const next = appReducer(full, { type: 'ADD_REQUEST_HISTORY', payload: makeEntry('newest') });
    expect(next.requestHistory).toHaveLength(200);
    expect(next.requestHistory[0].id).toBe('newest');
    // e199 was at the tail (oldest) and should have been sliced off
    expect(next.requestHistory.find(e => e.id === 'e199')).toBeUndefined();
    // e0 (second position after prepend) should still be present
    expect(next.requestHistory.find(e => e.id === 'e0')).toBeDefined();
  });

  it('does not mutate the original state', () => {
    const s: AppState = { ...initialState };
    appReducer(s, { type: 'ADD_REQUEST_HISTORY', payload: makeEntry('a') });
    expect(s.requestHistory).toHaveLength(0);
  });
});

// ─── CLEAR_REQUEST_HISTORY ────────────────────────────────────────────────────

describe('CLEAR_REQUEST_HISTORY', () => {
  it('empties a populated history list', () => {
    const next = appReducer(stateWithHistory(), { type: 'CLEAR_REQUEST_HISTORY' });
    expect(next.requestHistory).toEqual([]);
  });

  it('is a no-op on an already-empty list', () => {
    const next = appReducer(initialState, { type: 'CLEAR_REQUEST_HISTORY' });
    expect(next.requestHistory).toEqual([]);
  });
});

// ─── SET_REQUEST_HISTORY ──────────────────────────────────────────────────────

describe('SET_REQUEST_HISTORY', () => {
  it('replaces an empty list with the given entries', () => {
    const entries = [makeEntry('x'), makeEntry('y')];
    const next = appReducer(initialState, { type: 'SET_REQUEST_HISTORY', payload: entries });
    expect(next.requestHistory).toHaveLength(2);
    expect(next.requestHistory.map(e => e.id)).toEqual(['x', 'y']);
  });

  it('replaces a non-empty list entirely', () => {
    const next = appReducer(stateWithHistory(), {
      type: 'SET_REQUEST_HISTORY',
      payload: [makeEntry('only')],
    });
    expect(next.requestHistory).toHaveLength(1);
    expect(next.requestHistory[0].id).toBe('only');
  });

  it('accepts an empty array, clearing existing history', () => {
    const next = appReducer(stateWithHistory(), { type: 'SET_REQUEST_HISTORY', payload: [] });
    expect(next.requestHistory).toEqual([]);
  });
});

// ─── OPEN_HISTORY_SNAPSHOT ────────────────────────────────────────────────────

describe('OPEN_HISTORY_SNAPSHOT', () => {
  it('always creates a new tab (no deduplication)', () => {
    const item = makeItem('item1');
    const payload = { collectionId: 'col1', item };
    const s1 = appReducer(initialState, { type: 'OPEN_HISTORY_SNAPSHOT', payload });
    const s2 = appReducer(s1, { type: 'OPEN_HISTORY_SNAPSHOT', payload });
    expect(s2.tabs).toHaveLength(2);
  });

  it('creates a new tab even when OPEN_TAB would have deduped the same item', () => {
    const item = makeItem('item1');
    const afterTab = appReducer(initialState, {
      type: 'OPEN_TAB',
      payload: { collectionId: 'col1', item },
    });
    expect(afterTab.tabs).toHaveLength(1);

    const afterSnap = appReducer(afterTab, {
      type: 'OPEN_HISTORY_SNAPSHOT',
      payload: { collectionId: 'col1', item },
    });
    expect(afterSnap.tabs).toHaveLength(2);
  });

  it('sets activeTabId to the new tab', () => {
    const item = makeItem('item1');
    const next = appReducer(initialState, {
      type: 'OPEN_HISTORY_SNAPSHOT',
      payload: { collectionId: 'col1', item },
    });
    expect(next.activeTabId).toBe(next.tabs[0].id);
  });

  it('sets activeRequest to the payload item', () => {
    const item = makeItem('item1');
    const next = appReducer(initialState, {
      type: 'OPEN_HISTORY_SNAPSHOT',
      payload: { collectionId: 'col1', item },
    });
    expect(next.activeRequest).toEqual({ collectionId: 'col1', item });
  });

  it('initialises the new tab with null response and isLoading false', () => {
    const item = makeItem('item1');
    const next = appReducer(initialState, {
      type: 'OPEN_HISTORY_SNAPSHOT',
      payload: { collectionId: 'col1', item },
    });
    expect(next.tabs[0].response).toBeNull();
    expect(next.tabs[0].isLoading).toBe(false);
  });

  it('sets fromHistory: true on the new tab', () => {
    const item = makeItem('item1');
    const next = appReducer(initialState, {
      type: 'OPEN_HISTORY_SNAPSHOT',
      payload: { collectionId: 'col1', item },
    });
    expect(next.tabs[0].fromHistory).toBe(true);
  });
});

// ─── CLEAR_TAB_HISTORY_FLAG ───────────────────────────────────────────────────

describe('CLEAR_TAB_HISTORY_FLAG', () => {
  it('sets fromHistory to false on the matching tab', () => {
    const item = makeItem('item1');
    const withTab = appReducer(initialState, {
      type: 'OPEN_HISTORY_SNAPSHOT',
      payload: { collectionId: 'col1', item },
    });
    const tabId = withTab.tabs[0].id;
    const next = appReducer(withTab, { type: 'CLEAR_TAB_HISTORY_FLAG', payload: tabId });
    expect(next.tabs[0].fromHistory).toBe(false);
  });

  it('leaves other tabs unchanged', () => {
    const item1 = makeItem('item1');
    const item2 = makeItem('item2');
    const s1 = appReducer(initialState, { type: 'OPEN_HISTORY_SNAPSHOT', payload: { collectionId: 'col1', item: item1 } });
    const s2 = appReducer(s1, { type: 'OPEN_HISTORY_SNAPSHOT', payload: { collectionId: 'col1', item: item2 } });
    const tabId = s2.tabs[0].id; // clear flag on the first tab only
    const next = appReducer(s2, { type: 'CLEAR_TAB_HISTORY_FLAG', payload: tabId });
    expect(next.tabs[0].fromHistory).toBe(false);
    expect(next.tabs[1].fromHistory).toBe(true);
  });

  it('OPEN_HISTORY_SNAPSHOT followed by CLEAR_TAB_HISTORY_FLAG results in fromHistory: false', () => {
    const item = makeItem('item1');
    const s1 = appReducer(initialState, { type: 'OPEN_HISTORY_SNAPSHOT', payload: { collectionId: 'col1', item } });
    expect(s1.tabs[0].fromHistory).toBe(true);
    const s2 = appReducer(s1, { type: 'CLEAR_TAB_HISTORY_FLAG', payload: s1.tabs[0].id });
    expect(s2.tabs[0].fromHistory).toBe(false);
  });
});

// ─── OPEN_TAB deduplication (regression) ─────────────────────────────────────

describe('OPEN_TAB', () => {
  it('focuses the existing tab when the same collectionId + item.id already open', () => {
    const item = makeItem('item1');
    const s1 = appReducer(initialState, { type: 'OPEN_TAB', payload: { collectionId: 'col1', item } });
    const existingTabId = s1.activeTabId;

    // Open same item again — should NOT add a second tab
    const s2 = appReducer(s1, { type: 'OPEN_TAB', payload: { collectionId: 'col1', item } });
    expect(s2.tabs).toHaveLength(1);
    expect(s2.activeTabId).toBe(existingTabId);
  });
});

// ─── Workspace transitions reset history ──────────────────────────────────────

describe('workspace transitions reset requestHistory', () => {
  it('CREATE_WORKSPACE resets requestHistory to []', () => {
    const next = appReducer(stateWithHistory(), {
      type: 'CREATE_WORKSPACE',
      payload: workspace,
    });
    expect(next.requestHistory).toEqual([]);
  });

  it('SWITCH_WORKSPACE resets requestHistory to []', () => {
    const next = appReducer(stateWithHistory(), {
      type: 'SWITCH_WORKSPACE',
      payload: { workspace, data: emptyWorkspaceData },
    });
    expect(next.requestHistory).toEqual([]);
  });

  it('SWITCH_WORKSPACE clears the console, agent runs included: they do not show in another workspace', () => {
    const entry = { id: 'a1', timestamp: 1, method: 'GET', url: 'https://api.test/a', requestHeaders: [], response: null, source: 'agent' as const };
    const opened = appReducer({ ...initialState, consoleLogs: [entry] }, { type: 'ADD_CONSOLE_LOG', payload: { ...entry, id: 'a2' } });
    // a run that ends after the user went to another workspace does not write there
    const elsewhere = { ...initialState, activeWorkspaceId: 'b', consoleLogs: [] };
    expect(appReducer(elsewhere, { type: 'ADD_CONSOLE_LOG', payload: entry, workspaceId: 'a' }).consoleLogs).toHaveLength(0);
    expect(appReducer(elsewhere, { type: 'ADD_CONSOLE_LOG', payload: entry, workspaceId: 'b' }).consoleLogs).toHaveLength(1);
    expect(opened.consoleLogs).toHaveLength(2);
    const next = appReducer(opened, { type: 'SWITCH_WORKSPACE', payload: { workspace, data: emptyWorkspaceData } });
    expect(next.consoleLogs).toEqual([]);
  });

  it('DUPLICATE_WORKSPACE resets requestHistory to []', () => {
    const next = appReducer(stateWithHistory(), {
      type: 'DUPLICATE_WORKSPACE',
      payload: { workspace, data: emptyWorkspaceData },
    });
    expect(next.requestHistory).toEqual([]);
  });
});

// ─── CLEAR_WORKSPACE_COLLECTIONS ─────────────────────────────────────────────
//
// Feature: "Empty workspace" button in Manage Workspaces → Workspaces tab.
//
// The `CLEAR_WORKSPACE_COLLECTIONS` action is dispatched by the
// `handleClearCollections` handler inside `WorkspacesTab` when the user
// confirms the "Empty workspace" dialog.  It is only dispatched for the
// *active* workspace — inactive workspaces are cleared at the storage layer
// (StorageDriver.writeWorkspace) without touching UI state.
//
// Responsibility of this action (reducer scope):
//   • Zero out `collections` and `collectionVariables`.
//   • Close all open tabs: `tabs`, `activeTabId`.
//   • Nullify derived UI state that would become stale: `activeRequest`,
//     `response`, `runnerResults`.
//
// Intentionally NOT cleared by this action (design boundaries):
//   • `mockCollections` / `mockRoutes` — the Mock Server panel manages its own
//     data set independently of API collections.
//   • `environments` / `globalVariables` / `cookieJar` — not collection data.
//   • `workspaces` / `activeWorkspaceId` — structural, not content.
//   • `isRunning` / `activeEnvironmentId` / any other flag-style state.
//
// Suite structure:
//   stateWithCollections() — local fixture builder: one collection, one
//   collectionVariable entry, one open tab, an activeRequest, a response,
//   and a non-null runnerResults array.

describe('CLEAR_WORKSPACE_COLLECTIONS', () => {
  function stateWithCollections(): AppState {
    const collection = {
      _id: 'col1',
      info: { name: 'My Collection', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      item: [makeItem('req1')],
    };
    const tab = {
      id: 'tab1',
      collectionId: 'col1',
      item: makeItem('req1'),
      isDirty: false,
      response: null,
      isLoading: false,
    };
    return {
      ...initialState,
      collections: [collection],
      collectionVariables: { col1: { baseUrl: 'http://localhost' } },
      tabs: [tab],
      activeTabId: 'tab1',
      activeRequest: { collectionId: 'col1', item: makeItem('req1') },
      response: { status: 200, statusText: 'OK', headers: {}, body: '', responseTime: 10, size: 0, testResults: [], error: null } as AppState['response'],
      runnerResults: [],
    };
  }

  it('sets collections to []', () => {
    const next = appReducer(stateWithCollections(), { type: 'CLEAR_WORKSPACE_COLLECTIONS' });
    expect(next.collections).toEqual([]);
  });

  it('sets collectionVariables to {}', () => {
    const next = appReducer(stateWithCollections(), { type: 'CLEAR_WORKSPACE_COLLECTIONS' });
    expect(next.collectionVariables).toEqual({});
  });

  it('sets tabs to [] and activeTabId to null', () => {
    const next = appReducer(stateWithCollections(), { type: 'CLEAR_WORKSPACE_COLLECTIONS' });
    expect(next.tabs).toEqual([]);
    expect(next.activeTabId).toBeNull();
  });

  it('sets activeRequest and response to null', () => {
    const next = appReducer(stateWithCollections(), { type: 'CLEAR_WORKSPACE_COLLECTIONS' });
    expect(next.activeRequest).toBeNull();
    expect(next.response).toBeNull();
  });

  it('sets runnerResults to null', () => {
    const next = appReducer(stateWithCollections(), { type: 'CLEAR_WORKSPACE_COLLECTIONS' });
    expect(next.runnerResults).toBeNull();
  });

  it('does not mutate workspaces or environments', () => {
    const s = stateWithCollections();
    const ws: AppState['workspaces'] = [workspace];
    const env = { _id: 'env1', name: 'Dev', values: [] };
    const withExtras = { ...s, workspaces: ws, environments: [env], globalVariables: { HOST: 'http://api' } };
    const next = appReducer(withExtras, { type: 'CLEAR_WORKSPACE_COLLECTIONS' });
    expect(next.workspaces).toBe(ws);
    expect(next.environments).toEqual([env]);
    expect(next.globalVariables).toEqual({ HOST: 'http://api' });
  });

  it('is idempotent — dispatching on an already-empty state produces no error', () => {
    const next = appReducer(initialState, { type: 'CLEAR_WORKSPACE_COLLECTIONS' });
    expect(next.collections).toEqual([]);
    expect(next.collectionVariables).toEqual({});
    expect(next.tabs).toEqual([]);
    expect(next.activeTabId).toBeNull();
    expect(next.activeRequest).toBeNull();
    expect(next.response).toBeNull();
    expect(next.runnerResults).toBeNull();
  });

  it('clears all tabs regardless of which collections they belong to', () => {
    const col1 = {
      _id: 'col1',
      info: { name: 'A', schema: '' },
      item: [makeItem('r1')],
    };
    const col2 = {
      _id: 'col2',
      info: { name: 'B', schema: '' },
      item: [makeItem('r2')],
    };
    const tabs = [
      { id: 'tab1', collectionId: 'col1', item: makeItem('r1'), isDirty: false, response: null, isLoading: false },
      { id: 'tab2', collectionId: 'col2', item: makeItem('r2'), isDirty: true,  response: null, isLoading: false },
    ];
    const s: AppState = {
      ...initialState,
      collections: [col1, col2],
      collectionVariables: { col1: { k: 'v' }, col2: { k2: 'v2' } },
      tabs,
      activeTabId: 'tab1',
    };
    const next = appReducer(s, { type: 'CLEAR_WORKSPACE_COLLECTIONS' });
    expect(next.collections).toEqual([]);
    expect(next.collectionVariables).toEqual({});
    expect(next.tabs).toEqual([]);
    expect(next.activeTabId).toBeNull();
  });

  it('preserves mockCollections and mockRoutes — they are out of scope for this action', () => {
    const mockCol = { id: 'mc1', name: 'Mock API', enabled: true, description: '' };
    const mockRoute = {
      id: 'mr1', enabled: true, method: 'GET', path: '/ping',
      statusCode: 200, responseHeaders: [], responseBody: '{}', delay: 0, description: '',
    };
    const s: AppState = {
      ...stateWithCollections(),
      mockCollections: [mockCol],
      mockRoutes: [mockRoute],
    };
    const next = appReducer(s, { type: 'CLEAR_WORKSPACE_COLLECTIONS' });
    expect(next.mockCollections).toEqual([mockCol]);
    expect(next.mockRoutes).toEqual([mockRoute]);
  });

  it('preserves isRunning and activeEnvironmentId', () => {
    const s: AppState = {
      ...stateWithCollections(),
      isRunning: true,
      activeEnvironmentId: 'env-42',
    };
    const next = appReducer(s, { type: 'CLEAR_WORKSPACE_COLLECTIONS' });
    expect(next.isRunning).toBe(true);
    expect(next.activeEnvironmentId).toBe('env-42');
  });
});

// ─── DUPLICATE_TAB ────────────────────────────────────────────────────────────

describe('DUPLICATE_TAB', () => {
  /** Build a minimal state with one or more open tabs. */
  function stateWithTabs(...items: CollectionItem[]): AppState {
    const tabs = items.map((item, i) => ({
      id: `tab${i + 1}`,
      collectionId: i === 0 ? 'col1' : '',
      item,
      response: null,
      isLoading: false,
    }));
    return {
      ...initialState,
      tabs,
      activeTabId: tabs[0].id,
      activeRequest: { collectionId: tabs[0].collectionId, item: tabs[0].item },
    };
  }

  it('inserts a new tab immediately after the source tab', () => {
    const item = makeItem('req1');
    const s = stateWithTabs(item, makeItem('req2'));
    const next = appReducer(s, { type: 'DUPLICATE_TAB', payload: 'tab1' });

    expect(next.tabs).toHaveLength(3);
    expect(next.tabs[0].id).toBe('tab1');      // source unchanged at index 0
    expect(next.tabs[2].id).toBe('tab2');      // original second tab pushed to index 2
    // duplicate is at index 1
    expect(next.tabs[1].id).not.toBe('tab1');
    expect(next.tabs[1].id).not.toBe('tab2');
  });

  it('activates the new duplicate tab', () => {
    const s = stateWithTabs(makeItem('req1'));
    const next = appReducer(s, { type: 'DUPLICATE_TAB', payload: 'tab1' });
    expect(next.activeTabId).toBe(next.tabs[1].id);
  });

  it('sets activeRequest to the duplicate item', () => {
    const s = stateWithTabs(makeItem('req1'));
    const next = appReducer(s, { type: 'DUPLICATE_TAB', payload: 'tab1' });
    const dupTab = next.tabs[1];
    expect(next.activeRequest).toEqual({ collectionId: '', item: dupTab.item });
  });

  it('duplicate tab is always orphaned (collectionId = "")', () => {
    const item = makeItem('req1');
    const s = stateWithTabs(item); // source has collectionId: 'col1'
    const next = appReducer(s, { type: 'DUPLICATE_TAB', payload: 'tab1' });
    expect(next.tabs[1].collectionId).toBe('');
  });

  it('duplicate item gets a new unique id — different from the source item id', () => {
    const item = makeItem('req1');
    const s = stateWithTabs(item);
    const next = appReducer(s, { type: 'DUPLICATE_TAB', payload: 'tab1' });
    expect(next.tabs[1].item.id).toBeDefined();
    expect(next.tabs[1].item.id).not.toBe(item.id);
  });

  it('duplicate tab gets a new unique tab id — different from the source tab id', () => {
    const s = stateWithTabs(makeItem('req1'));
    const next = appReducer(s, { type: 'DUPLICATE_TAB', payload: 'tab1' });
    expect(next.tabs[1].id).not.toBe('tab1');
  });

  it('appends " (copy)" to the duplicate item name', () => {
    const item: CollectionItem = { id: 'req1', name: 'My Request', request: { method: 'GET', url: 'https://example.com' } };
    const s = stateWithTabs(item);
    const next = appReducer(s, { type: 'DUPLICATE_TAB', payload: 'tab1' });
    expect(next.tabs[1].item.name).toBe('My Request (copy)');
  });

  it('duplicate is a deep copy — mutating source item does not affect duplicate', () => {
    const item: CollectionItem = {
      id: 'req1',
      name: 'Original',
      request: { method: 'GET', url: 'https://example.com', header: [{ key: 'X-Foo', value: 'bar' }] },
    };
    const s = stateWithTabs(item);
    const next = appReducer(s, { type: 'DUPLICATE_TAB', payload: 'tab1' });

    // Mutate the source — this must not affect the duplicate
    (next.tabs[0].item.request!.header as Array<{ key: string; value: string }>)[0].value = 'mutated';
    expect(
      (next.tabs[1].item.request!.header as Array<{ key: string; value: string }>)[0].value
    ).toBe('bar');
  });

  it('initialises the duplicate tab with null response and isLoading false', () => {
    const s = stateWithTabs(makeItem('req1'));
    const next = appReducer(s, { type: 'DUPLICATE_TAB', payload: 'tab1' });
    expect(next.tabs[1].response).toBeNull();
    expect(next.tabs[1].isLoading).toBe(false);
  });

  it('resets top-level response and isLoading on the state', () => {
    const s = {
      ...stateWithTabs(makeItem('req1')),
      response: { status: 200, statusText: 'OK', headers: {}, body: '', responseTime: 10, size: 0, testResults: [], error: null } as AppState['response'],
      isLoading: true,
    };
    const next = appReducer(s, { type: 'DUPLICATE_TAB', payload: 'tab1' });
    expect(next.response).toBeNull();
    expect(next.isLoading).toBe(false);
  });

  it('is a no-op when the tabId does not exist', () => {
    const s = stateWithTabs(makeItem('req1'));
    const next = appReducer(s, { type: 'DUPLICATE_TAB', payload: 'nonexistent' });
    expect(next).toBe(s); // same reference — state unchanged
  });

  it('does not mutate the original state', () => {
    const s = stateWithTabs(makeItem('req1'));
    const originalTabCount = s.tabs.length;
    appReducer(s, { type: 'DUPLICATE_TAB', payload: 'tab1' });
    expect(s.tabs).toHaveLength(originalTabCount);
  });

  it('duplicating the last tab appends at the end', () => {
    const s = stateWithTabs(makeItem('req1'), makeItem('req2'));
    const next = appReducer(s, { type: 'DUPLICATE_TAB', payload: 'tab2' });

    expect(next.tabs).toHaveLength(3);
    expect(next.tabs[0].id).toBe('tab1');
    expect(next.tabs[1].id).toBe('tab2');
    // duplicate is at index 2
    expect(next.tabs[2].item.name).toBe('Test (copy)');
  });
});

// ─── Runner run history ───────────────────────────────────────────────────────


function makeRun(id: string, name = `Run ${id}`): SavedRunnerRun {
  return {
    id,
    name,
    collectionId: 'col1',
    collectionName: 'My Collection',
    timestamp: Date.now(),
    iterations: [],
    config: {
      collectionId: 'col1',
      selectedRequestIds: [],
      executionOrder: ['req1'],
      iterations: 1,
      delay: 0,
      executeChildRequests: false,
      conditionalExecution: false,
    },
    summary: { requests: 2, passed: 1, failed: 0, errors: 0 },
  };
}

function stateWithRuns(recent: SavedRunnerRun[] = [], saved: SavedRunnerRun[] = []): AppState {
  return { ...initialState, recentRuns: recent, savedRuns: saved };
}

describe('ADD_RECENT_RUN', () => {
  it('adds the first run to an empty list', () => {
    const run = makeRun('r1');
    const next = appReducer(initialState, { type: 'ADD_RECENT_RUN', payload: run });
    expect(next.recentRuns).toHaveLength(1);
    expect(next.recentRuns[0].id).toBe('r1');
  });

  it('prepends so the newest run comes first', () => {
    const s = stateWithRuns([makeRun('old')]);
    const next = appReducer(s, { type: 'ADD_RECENT_RUN', payload: makeRun('new') });
    expect(next.recentRuns[0].id).toBe('new');
    expect(next.recentRuns[1].id).toBe('old');
  });

  it('caps the list at 5 entries, dropping the oldest', () => {
    const runs = ['r1', 'r2', 'r3', 'r4', 'r5'].map(id => makeRun(id));
    const s = stateWithRuns(runs);
    const fresh = makeRun('r6');
    const next = appReducer(s, { type: 'ADD_RECENT_RUN', payload: fresh });
    expect(next.recentRuns).toHaveLength(5);
    expect(next.recentRuns[0].id).toBe('r6');
    expect(next.recentRuns.find(r => r.id === 'r5')).toBeUndefined();
  });

  it('does not mutate savedRuns', () => {
    const saved = [makeRun('s1')];
    const s = stateWithRuns([], saved);
    const next = appReducer(s, { type: 'ADD_RECENT_RUN', payload: makeRun('r1') });
    expect(next.savedRuns).toBe(saved);
  });
});

describe('SET_RECENT_RUNS', () => {
  it('replaces the entire recentRuns list', () => {
    const s = stateWithRuns([makeRun('r1'), makeRun('r2')]);
    const next = appReducer(s, { type: 'SET_RECENT_RUNS', payload: [] });
    expect(next.recentRuns).toEqual([]);
  });
});

describe('SAVE_RUNNER_RUN', () => {
  it('prepends the new run to savedRuns', () => {
    const s = stateWithRuns([], [makeRun('s1')]);
    const next = appReducer(s, { type: 'SAVE_RUNNER_RUN', payload: makeRun('s2') });
    expect(next.savedRuns).toHaveLength(2);
    expect(next.savedRuns[0].id).toBe('s2');
  });

  it('does not mutate recentRuns', () => {
    const recent = [makeRun('r1')];
    const s = stateWithRuns(recent);
    const next = appReducer(s, { type: 'SAVE_RUNNER_RUN', payload: makeRun('s1') });
    expect(next.recentRuns).toBe(recent);
  });
});

describe('DELETE_SAVED_RUN', () => {
  it('removes the run with the given id', () => {
    const s = stateWithRuns([], [makeRun('s1'), makeRun('s2')]);
    const next = appReducer(s, { type: 'DELETE_SAVED_RUN', payload: 's1' });
    expect(next.savedRuns).toHaveLength(1);
    expect(next.savedRuns[0].id).toBe('s2');
  });

  it('is a no-op for an unknown id', () => {
    const s = stateWithRuns([], [makeRun('s1')]);
    const next = appReducer(s, { type: 'DELETE_SAVED_RUN', payload: 'nope' });
    expect(next.savedRuns).toHaveLength(1);
  });
});

describe('UPDATE_SAVED_RUN', () => {
  it('replaces the matching saved run in place', () => {
    const s = stateWithRuns([], [makeRun('s1', 'Original'), makeRun('s2')]);
    const updated = { ...makeRun('s1'), name: 'Renamed' };
    const next = appReducer(s, { type: 'UPDATE_SAVED_RUN', payload: updated });
    expect(next.savedRuns).toHaveLength(2);
    expect(next.savedRuns[0].name).toBe('Renamed');
    expect(next.savedRuns[1].id).toBe('s2');
  });

  it('preserves array order after update', () => {
    const s = stateWithRuns([], [makeRun('s1'), makeRun('s2'), makeRun('s3')]);
    const updated = { ...makeRun('s2'), name: 'Middle updated' };
    const next = appReducer(s, { type: 'UPDATE_SAVED_RUN', payload: updated });
    expect(next.savedRuns.map(r => r.id)).toEqual(['s1', 's2', 's3']);
  });

  it('is a no-op for an unknown id', () => {
    const s = stateWithRuns([], [makeRun('s1')]);
    const next = appReducer(s, { type: 'UPDATE_SAVED_RUN', payload: makeRun('nope') });
    expect(next.savedRuns).toHaveLength(1);
    expect(next.savedRuns[0].id).toBe('s1');
  });

  it('does not mutate recentRuns', () => {
    const recent = [makeRun('r1')];
    const s = stateWithRuns(recent, [makeRun('s1')]);
    const next = appReducer(s, { type: 'UPDATE_SAVED_RUN', payload: { ...makeRun('s1'), name: 'New name' } });
    expect(next.recentRuns).toBe(recent);
  });
});

describe('LOAD_RUNNER_RUN', () => {
  it('sets runnerLoadedRun to the given run', () => {
    const run = makeRun('r1');
    const next = appReducer(initialState, { type: 'LOAD_RUNNER_RUN', payload: run });
    expect(next.runnerLoadedRun).toBe(run);
  });

  it('switches view to runner', () => {
    const run = makeRun('r1');
    const next = appReducer(initialState, { type: 'LOAD_RUNNER_RUN', payload: run });
    expect(next.view).toBe('runner');
  });
});

describe('CLEAR_LOADED_RUNNER_RUN', () => {
  it('nullifies runnerLoadedRun', () => {
    const s = { ...initialState, runnerLoadedRun: makeRun('r1') };
    const next = appReducer(s, { type: 'CLEAR_LOADED_RUNNER_RUN' });
    expect(next.runnerLoadedRun).toBeNull();
  });
});

describe('workspace transitions reset runner runs', () => {
  function stateWithRunnerData(): AppState {
    return {
      ...initialState,
      recentRuns: [makeRun('r1')],
      savedRuns: [makeRun('s1')],
      runnerLoadedRun: makeRun('r2'),
    };
  }

  it('CREATE_WORKSPACE resets recentRuns, savedRuns, runnerLoadedRun', () => {
    const next = appReducer(stateWithRunnerData(), { type: 'CREATE_WORKSPACE', payload: workspace });
    expect(next.recentRuns).toEqual([]);
    expect(next.savedRuns).toEqual([]);
    expect(next.runnerLoadedRun).toBeNull();
  });

  it('SWITCH_WORKSPACE resets recentRuns, savedRuns, runnerLoadedRun', () => {
    const next = appReducer(stateWithRunnerData(), {
      type: 'SWITCH_WORKSPACE',
      payload: { workspace, data: emptyWorkspaceData },
    });
    expect(next.recentRuns).toEqual([]);
    expect(next.savedRuns).toEqual([]);
    expect(next.runnerLoadedRun).toBeNull();
  });

  it('DUPLICATE_WORKSPACE resets recentRuns, savedRuns, runnerLoadedRun', () => {
    const next = appReducer(stateWithRunnerData(), {
      type: 'DUPLICATE_WORKSPACE',
      payload: { workspace, data: emptyWorkspaceData },
    });
    expect(next.recentRuns).toEqual([]);
    expect(next.savedRuns).toEqual([]);
    expect(next.runnerLoadedRun).toBeNull();
  });
});

// ─── Workspace data import: CREATE_WORKSPACE vs DUPLICATE_WORKSPACE ───────────
//
// These tests pin the behaviour that a workspace data import MUST use
// DUPLICATE_WORKSPACE (not CREATE_WORKSPACE) so that in-memory state carries
// the imported data and the debounced persist effect writes the correct content
// back to disk rather than overwriting it with empty arrays.

describe('workspace data import — action choice determines persisted content', () => {
  const importedData: WorkspaceData = {
    collections: [
      {
        _id: 'col-imported',
        info: { name: 'Imported Collection', schema: '' },
        item: [{ id: 'req-1', name: 'GET /users', request: { method: 'GET', url: 'https://api.example.com/users' } }],
      },
    ],
    environments: [{ _id: 'env-1', name: 'Production', values: [{ key: 'BASE_URL', value: 'https://prod.example.com', enabled: true }] }],
    activeEnvironmentId: 'env-1',
    collectionVariables: { 'col-imported': { timeout: '5000' } },
    globalVariables: { RETRY: '3' },
    cookieJar: { 'api.example.com': [{ name: 'session', value: 'abc', domain: 'api.example.com', path: '/', expires: null, httpOnly: false, secure: false, sameSite: 'Lax', enabled: true }] },
    mockCollections: [],
    mockRoutes: [],
    mockPort: 4000,
  };

  it('CREATE_WORKSPACE erases imported data — demonstrates the wrong pattern', () => {
    // This test documents the bug: dispatching CREATE_WORKSPACE after writing
    // imported data to disk immediately zeroes out in-memory state. The 300 ms
    // debounced persist effect will then overwrite the disk file with empty data.
    const next = appReducer(initialState, { type: 'CREATE_WORKSPACE', payload: workspace });

    expect(next.collections).toEqual([]);
    expect(next.environments).toEqual([]);
    expect(next.activeEnvironmentId).toBeNull();
    expect(next.collectionVariables).toEqual({});
    expect(next.globalVariables).toEqual({});
    expect(next.cookieJar).toEqual({});
    expect(next.mockPort).toBe(3002);
  });

  it('DUPLICATE_WORKSPACE preserves imported data in memory — the correct pattern', () => {
    // Dispatching DUPLICATE_WORKSPACE with the import payload keeps all data
    // fields in state so the debounced persist effect writes the correct content.
    const next = appReducer(initialState, {
      type: 'DUPLICATE_WORKSPACE',
      payload: { workspace, data: importedData },
    });

    expect(next.activeWorkspaceId).toBe(workspace.id);
    expect(next.workspaces).toContainEqual(workspace);
    expect(next.collections).toHaveLength(1);
    expect(next.collections[0]._id).toBe('col-imported');
    expect(next.environments).toHaveLength(1);
    expect(next.environments[0]._id).toBe('env-1');
    expect(next.activeEnvironmentId).toBe('env-1');
    expect(next.collectionVariables).toEqual({ 'col-imported': { timeout: '5000' } });
    expect(next.globalVariables).toEqual({ RETRY: '3' });
    expect(next.cookieJar).toEqual(importedData.cookieJar);
    expect(next.mockPort).toBe(4000);
  });

  it('DUPLICATE_WORKSPACE request items get ensureIds applied', () => {
    // ensureIds is called inside the DUPLICATE_WORKSPACE case — items without
    // an id should receive one, items with an id should keep it.
    const dataWithId: WorkspaceData = {
      ...emptyWorkspaceData,
      collections: [
        {
          _id: 'col-1',
          info: { name: 'Col', schema: '' },
          item: [{ id: 'req-keep', name: 'Keep me', request: { method: 'GET', url: '' } }],
        },
      ],
    };
    const next = appReducer(initialState, {
      type: 'DUPLICATE_WORKSPACE',
      payload: { workspace, data: dataWithId },
    });
    expect(next.collections[0].item[0].id).toBe('req-keep');
  });

  it('after DUPLICATE_WORKSPACE the debounced persist sees non-empty collections', () => {
    // Simulate the debounced persist snapshot: it reads state.collections after
    // the dispatch. With DUPLICATE_WORKSPACE this should be the imported list.
    const next = appReducer(initialState, {
      type: 'DUPLICATE_WORKSPACE',
      payload: { workspace, data: importedData },
    });
    // The persist effect reads these fields to build its WorkspaceData snapshot:
    const persistSnapshot: WorkspaceData = {
      collections: next.collections,
      environments: next.environments,
      activeEnvironmentId: next.activeEnvironmentId,
      collectionVariables: next.collectionVariables,
      globalVariables: next.globalVariables,
      cookieJar: next.cookieJar,
      mockCollections: next.mockCollections,
      mockRoutes: next.mockRoutes,
      mockPort: next.mockPort,
    };
    // The snapshot that would be written to disk should carry the imported data:
    expect(persistSnapshot.collections).toHaveLength(1);
    expect(persistSnapshot.environments).toHaveLength(1);
    expect(persistSnapshot.globalVariables).toEqual({ RETRY: '3' });
    expect(persistSnapshot.mockPort).toBe(4000);
  });

  it('after CREATE_WORKSPACE the debounced persist snapshot is empty — wrong for import', () => {
    // Documents the data-loss scenario: CREATE_WORKSPACE leaves empty fields,
    // so the debounced persist will overwrite the imported file with empty data.
    const next = appReducer(initialState, { type: 'CREATE_WORKSPACE', payload: workspace });
    const persistSnapshot: WorkspaceData = {
      collections: next.collections,
      environments: next.environments,
      activeEnvironmentId: next.activeEnvironmentId,
      collectionVariables: next.collectionVariables,
      globalVariables: next.globalVariables,
      cookieJar: next.cookieJar,
      mockCollections: next.mockCollections,
      mockRoutes: next.mockRoutes,
      mockPort: next.mockPort,
    };
    expect(persistSnapshot.collections).toEqual([]);
    expect(persistSnapshot.environments).toEqual([]);
    expect(persistSnapshot.globalVariables).toEqual({});
  });
});

// ─── RESTORE_TAB_SESSION ────────────────────────────────────────────────────

describe('RESTORE_TAB_SESSION', () => {
  /** Minimal state that has one collection containing the given items. */
  function stateWithCollection(...items: CollectionItem[]): AppState {
    return {
      ...initialState,
      collections: [{
        _id: 'col1',
        info: { name: 'My API', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
        item: items,
      }],
    };
  }

  it('restores tabs from valid collection/item refs', () => {
    const item = makeItem('req1');
    const s = stateWithCollection(item);
    const next = appReducer(s, {
      type: 'RESTORE_TAB_SESSION',
      payload: { tabs: [{ id: 'tab-a', collectionId: 'col1', itemId: 'req1' }], activeTabId: 'tab-a' },
    });
    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0].id).toBe('tab-a');
    expect(next.tabs[0].collectionId).toBe('col1');
  });

  it('sets activeTabId and activeRequest to the specified active tab', () => {
    const item = makeItem('req1');
    const s = stateWithCollection(item);
    const next = appReducer(s, {
      type: 'RESTORE_TAB_SESSION',
      payload: { tabs: [{ id: 'tab-a', collectionId: 'col1', itemId: 'req1' }], activeTabId: 'tab-a' },
    });
    expect(next.activeTabId).toBe('tab-a');
    expect(next.activeRequest).toEqual({ collectionId: 'col1', item });
  });

  it('restores multiple tabs preserving payload order', () => {
    const item1 = makeItem('req1');
    const item2 = makeItem('req2');
    const s = stateWithCollection(item1, item2);
    const next = appReducer(s, {
      type: 'RESTORE_TAB_SESSION',
      payload: {
        tabs: [
          { id: 'tab-a', collectionId: 'col1', itemId: 'req1' },
          { id: 'tab-b', collectionId: 'col1', itemId: 'req2' },
        ],
        activeTabId: 'tab-b',
      },
    });
    expect(next.tabs).toHaveLength(2);
    expect(next.tabs[0].id).toBe('tab-a');
    expect(next.tabs[1].id).toBe('tab-b');
    expect(next.activeTabId).toBe('tab-b');
  });

  it('skips refs whose collectionId is not present in state', () => {
    const item = makeItem('req1');
    const s = stateWithCollection(item);
    const next = appReducer(s, {
      type: 'RESTORE_TAB_SESSION',
      payload: {
        tabs: [
          { id: 'tab-a', collectionId: 'col1', itemId: 'req1' },
          { id: 'tab-b', collectionId: 'col-ghost', itemId: 'req1' },
        ],
        activeTabId: 'tab-a',
      },
    });
    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0].id).toBe('tab-a');
  });

  it('skips refs whose itemId is not found in the collection tree', () => {
    const item = makeItem('req1');
    const s = stateWithCollection(item);
    const next = appReducer(s, {
      type: 'RESTORE_TAB_SESSION',
      payload: {
        tabs: [{ id: 'tab-a', collectionId: 'col1', itemId: 'req-missing' }],
        activeTabId: 'tab-a',
      },
    });
    // All refs invalid — reducer returns same state reference unchanged
    expect(next).toBe(s);
  });

  it('returns the same state reference when payload.tabs is empty', () => {
    const s = stateWithCollection(makeItem('req1'));
    const next = appReducer(s, {
      type: 'RESTORE_TAB_SESSION',
      payload: { tabs: [], activeTabId: null },
    });
    expect(next).toBe(s);
  });

  it('falls back to first restored tab when activeTabId is null', () => {
    const item1 = makeItem('req1');
    const item2 = makeItem('req2');
    const s = stateWithCollection(item1, item2);
    const next = appReducer(s, {
      type: 'RESTORE_TAB_SESSION',
      payload: {
        tabs: [
          { id: 'tab-a', collectionId: 'col1', itemId: 'req1' },
          { id: 'tab-b', collectionId: 'col1', itemId: 'req2' },
        ],
        activeTabId: null,
      },
    });
    expect(next.activeTabId).toBe('tab-a');
    expect(next.activeRequest?.item.id).toBe('req1');
  });

  it('falls back to first restored tab when activeTabId does not match any restored tab', () => {
    const item = makeItem('req1');
    const s = stateWithCollection(item);
    const next = appReducer(s, {
      type: 'RESTORE_TAB_SESSION',
      payload: {
        tabs: [{ id: 'tab-a', collectionId: 'col1', itemId: 'req1' }],
        activeTabId: 'tab-does-not-exist',
      },
    });
    expect(next.activeTabId).toBe('tab-a');
  });

  it('initialises each restored tab with null response and isLoading false', () => {
    const item = makeItem('req1');
    const s = stateWithCollection(item);
    const next = appReducer(s, {
      type: 'RESTORE_TAB_SESSION',
      payload: { tabs: [{ id: 'tab-a', collectionId: 'col1', itemId: 'req1' }], activeTabId: 'tab-a' },
    });
    expect(next.tabs[0].response).toBeNull();
    expect(next.tabs[0].isLoading).toBe(false);
  });

  it('replaces previously open tabs entirely (does not merge)', () => {
    const item = makeItem('req1');
    const s: AppState = {
      ...stateWithCollection(item),
      tabs: [{ id: 'old-tab', collectionId: 'col1', item, response: null, isLoading: false }],
      activeTabId: 'old-tab',
    };
    const next = appReducer(s, {
      type: 'RESTORE_TAB_SESSION',
      payload: { tabs: [{ id: 'tab-a', collectionId: 'col1', itemId: 'req1' }], activeTabId: 'tab-a' },
    });
    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0].id).toBe('tab-a');
  });
});

// ─── Workspace data import: duplicate-ID guard ────────────────────────────────

describe('workspace data import — duplicate workspace ID', () => {
  it('DUPLICATE_WORKSPACE with an already-present id adds a second copy to workspaces list', () => {
    // The duplicate-ID guard lives in handleDataImportConfirm (before dispatch),
    // not in the reducer. This test documents what the reducer does if the guard
    // is bypassed — a second workspace with the same id would appear in the list.
    const existingState: AppState = {
      ...initialState,
      workspaces: [{ id: 'w-new', name: 'Existing', createdAt: '2026-01-01T00:00:00Z', type: 'local' }],
      activeWorkspaceId: 'w-new',
    };
    const duplicate: Workspace = { id: 'w-new', name: 'Duplicate', createdAt: '2026-04-01T00:00:00Z', type: 'local' };
    const next = appReducer(existingState, {
      type: 'DUPLICATE_WORKSPACE',
      payload: { workspace: duplicate, data: emptyWorkspaceData },
    });
    // Guard must prevent this in UI; reducer does not deduplicate.
    const count = next.workspaces.filter(w => w.id === 'w-new').length;
    expect(count).toBe(2);
  });
});

// ─── parseEnvironmentFile ─────────────────────────────────────────────────────

describe('parseEnvironmentFile', () => {
  it('keeps a Postman secret as a secret', () => {
    const env = parseEnvironmentFile({ name: 'E', values: [{ key: 'token', value: 'x', type: 'secret', enabled: true }, { key: 'url', value: 'y', type: 'default', enabled: true }] });
    expect(env.values.map(v => v.secret)).toEqual([true, undefined]);
  });

  it('imports a well-formed environment without error', () => {
    const env = parseEnvironmentFile({
      name: 'Staging',
      values: [{ key: 'HOST', value: 'example.com', enabled: true }],
    });
    expect(env.name).toBe('Staging');
    expect(env.values).toHaveLength(1);
    expect(env.values[0].key).toBe('HOST');
  });

  it('silently drops rows with a null key', () => {
    const env = parseEnvironmentFile({
      name: 'Env',
      values: [
        { key: null, value: 'x', enabled: true },
        { key: 'VALID', value: 'ok', enabled: true },
      ],
    });
    expect(env.values).toHaveLength(1);
    expect(env.values[0].key).toBe('VALID');
  });

  it('silently drops rows with an undefined key', () => {
    const env = parseEnvironmentFile({
      name: 'Env',
      values: [
        { value: 'no-key', enabled: true },
        { key: 'VALID', value: 'ok', enabled: true },
      ],
    });
    expect(env.values).toHaveLength(1);
    expect(env.values[0].key).toBe('VALID');
  });

  it('coerces a numeric key to its string representation without throwing', () => {
    const env = parseEnvironmentFile({
      name: 'Env',
      values: [{ key: 123, value: 'num', enabled: true }],
    });
    expect(env.values).toHaveLength(1);
    expect(env.values[0].key).toBe('123');
  });

  it('trims whitespace from string keys', () => {
    const env = parseEnvironmentFile({
      name: 'Env',
      values: [{ key: '  PADDED  ', value: 'v', enabled: true }],
    });
    expect(env.values[0].key).toBe('PADDED');
  });

  it('throws for input missing a name', () => {
    expect(() =>
      parseEnvironmentFile({ values: [{ key: 'A', value: '1', enabled: true }] })
    ).toThrow();
  });

  it('throws for input missing a values array', () => {
    expect(() => parseEnvironmentFile({ name: 'X' })).toThrow();
  });
});

// ─── Database Actions ─────────────────────────────────────────────────────────

describe('Database Actions', () => {
  const mockConn1 = {
    _id: 'db1',
    name: 'Main DB',
    type: 'postgres' as const,
    createdAt: '2026-01-01T00:00:00Z',
    host: 'localhost',
    port: 5432,
    username: 'user',
    password: 'pass',
    database: 'mydb',
    ssl: false,
  };

  const mockConn2 = {
    _id: 'db2',
    name: 'Backup DB',
    type: 'mysql' as const,
    createdAt: '2026-01-01T00:00:00Z',
    host: 'backup.example.com',
    port: 3306,
    username: 'user',
    password: 'pass',
    database: 'backupdb',
    ssl: false,
  };

  it('SET_ACTIVE_DATABASE sets the active database ID', () => {
    const state = { ...initialState, databases: [mockConn1, mockConn2] };
    const action = { type: 'SET_ACTIVE_DATABASE' as const, payload: 'db1' };
    const result = appReducer(state, action as any);
    expect(result.activeDatabaseId).toBe('db1');
  });

  it('SET_ACTIVE_DATABASE can set to null', () => {
    const state = { ...initialState, activeDatabaseId: 'db1', databases: [mockConn1] };
    const action = { type: 'SET_ACTIVE_DATABASE' as const, payload: null };
    const result = appReducer(state, action as any);
    expect(result.activeDatabaseId).toBeNull();
  });

  it('ADD_DATABASE auto-selects the first added connection', () => {
    const state = { ...initialState, databases: [], activeDatabaseId: null };
    const action = { type: 'ADD_DATABASE' as const, payload: mockConn1 };
    const result = appReducer(state, action as any);
    expect(result.databases).toContain(mockConn1);
    expect(result.activeDatabaseId).toBe('db1');
  });

  it('ADD_DATABASE preserves active selection if one exists', () => {
    const state = { ...initialState, databases: [mockConn1], activeDatabaseId: 'db1' };
    const action = { type: 'ADD_DATABASE' as const, payload: mockConn2 };
    const result = appReducer(state, action as any);
    expect(result.databases).toHaveLength(2);
    expect(result.activeDatabaseId).toBe('db1');
  });

  it('REMOVE_DATABASE falls back to first remaining when active is deleted', () => {
    const state = { ...initialState, databases: [mockConn1, mockConn2], activeDatabaseId: 'db1' };
    const action = { type: 'REMOVE_DATABASE' as const, payload: 'db1' };
    const result = appReducer(state, action as any);
    expect(result.databases).toEqual([mockConn2]);
    expect(result.activeDatabaseId).toBe('db2');
  });

  it('REMOVE_DATABASE sets activeDatabaseId to null when last connection deleted', () => {
    const state = { ...initialState, databases: [mockConn1], activeDatabaseId: 'db1' };
    const action = { type: 'REMOVE_DATABASE' as const, payload: 'db1' };
    const result = appReducer(state, action as any);
    expect(result.databases).toHaveLength(0);
    expect(result.activeDatabaseId).toBeNull();
  });

  it('REMOVE_DATABASE preserves activeDatabaseId when deleting non-active', () => {
    const state = { ...initialState, databases: [mockConn1, mockConn2], activeDatabaseId: 'db2' };
    const action = { type: 'REMOVE_DATABASE' as const, payload: 'db1' };
    const result = appReducer(state, action as any);
    expect(result.databases).toEqual([mockConn2]);
    expect(result.activeDatabaseId).toBe('db2');
  });

  it('HYDRATE_WORKSPACE restores activeDatabaseId from workspace data', () => {
    const state = initialState;
    const action = {
      type: 'HYDRATE_WORKSPACE' as const,
      payload: {
        workspaces: [],
        activeWorkspaceId: 'w1',
        ...emptyWorkspaceData,
        databases: [mockConn1],
        activeDatabaseId: 'db1',
      },
    };
    const result = appReducer(state, action as any);
    expect(result.databases).toEqual([mockConn1]);
    expect(result.activeDatabaseId).toBe('db1');
  });

  it('HYDRATE_WORKSPACE defaults activeDatabaseId to null if not in data', () => {
    const state = initialState;
    const action = {
      type: 'HYDRATE_WORKSPACE' as const,
      payload: {
        workspaces: [],
        activeWorkspaceId: 'w1',
        ...emptyWorkspaceData,
        databases: [mockConn1],
      },
    };
    const result = appReducer(state, action as any);
    expect(result.activeDatabaseId).toBeNull();
  });

  it('SWITCH_WORKSPACE restores activeDatabaseId from new workspace', () => {
    const state = { ...initialState, databases: [mockConn1], activeDatabaseId: 'db1' };
    const newWorkspace: Workspace = {
      id: 'w2',
      name: 'Other Workspace',
      createdAt: '2026-01-01T00:00:00Z',
      type: 'local',
    };
    const action = {
      type: 'SWITCH_WORKSPACE' as const,
      payload: {
        workspace: newWorkspace,
        data: { ...emptyWorkspaceData, databases: [mockConn2], activeDatabaseId: 'db2' },
      },
    };
    const result = appReducer(state, action as any);
    expect(result.databases).toEqual([mockConn2]);
    expect(result.activeDatabaseId).toBe('db2');
  });

  it('CREATE_WORKSPACE initializes activeDatabaseId to null', () => {
    const state = { ...initialState, databases: [mockConn1], activeDatabaseId: 'db1' };
    const newWorkspace: Workspace = {
      id: 'w-new',
      name: 'New',
      createdAt: '2026-01-01T00:00:00Z',
      type: 'local',
    };
    const action = { type: 'CREATE_WORKSPACE' as const, payload: newWorkspace };
    const result = appReducer(state, action as any);
    expect(result.databases).toHaveLength(0);
    expect(result.activeDatabaseId).toBeNull();
  });

  it('DUPLICATE_WORKSPACE preserves activeDatabaseId from duplicated workspace', () => {
    const state = initialState;
    const newWorkspace: Workspace = {
      id: 'w-dup',
      name: 'Duplicate',
      createdAt: '2026-01-01T00:00:00Z',
      type: 'local',
    };
    const action = {
      type: 'DUPLICATE_WORKSPACE' as const,
      payload: {
        workspace: newWorkspace,
        data: { ...emptyWorkspaceData, databases: [mockConn1], activeDatabaseId: 'db1' },
      },
    };
    const result = appReducer(state, action as any);
    expect(result.databases).toEqual([mockConn1]);
    expect(result.activeDatabaseId).toBe('db1');
  });

  it('RESTORE_SNAPSHOT restores activeDatabaseId', () => {
    const state = { ...initialState, databases: [mockConn1], activeDatabaseId: 'db1' };
    const action = {
      type: 'RESTORE_SNAPSHOT' as const,
      payload: { ...emptyWorkspaceData, databases: [mockConn2], activeDatabaseId: 'db2' },
    };
    const result = appReducer(state, action as any);
    expect(result.databases).toEqual([mockConn2]);
    expect(result.activeDatabaseId).toBe('db2');
  });
});

describe('example ids', () => {
  it('assigns ids to imported examples that have none', () => {
    const col = { _id: 'c1', info: { name: 'C', schema: '' }, item: [
      { id: 'i1', name: 'R', request: { method: 'GET', url: { raw: '' } }, response: [{ name: 'ok', code: 200 }, { id: 'keep', name: 'x' }] },
    ] } as never;
    const next = appReducer(initialState, { type: 'ADD_COLLECTION', payload: col });
    const ex = next.collections[0].item[0].response!;
    expect(ex[0].id).toBeTruthy();
    expect(ex[1].id).toBe('keep');
  });

  it('assigns ids to examples on UPDATE_COLLECTION', () => {
    const col = { _id: 'c1', info: { name: 'C', schema: '' }, item: [
      { id: 'i1', name: 'R', request: { method: 'GET', url: { raw: '' } }, response: [{ name: 'ok' }] },
    ] } as never;
    const start = { ...initialState, collections: [col] };
    const next = appReducer(start, { type: 'UPDATE_COLLECTION', payload: col });
    expect(next.collections[0].item[0].response![0].id).toBeTruthy();
  });
});

describe('OPEN_TAB with a response', () => {
  const item = { id: 'i1', name: 'R', request: { method: 'GET', url: { raw: '' } } } as never;
  const resp = { status: 200, statusText: 'OK', responseTime: 0, headers: {}, body: '', size: 0, testResults: [], error: null } as never;

  it('stores the response on a newly opened tab', () => {
    const next = appReducer(initialState, { type: 'OPEN_TAB', payload: { collectionId: 'c1', item, response: resp } });
    expect(next.response).toBe(resp);
    expect(next.tabs[0].response).toBe(resp);
  });

  it('replaces the response of an already open tab and keeps it when switching back', () => {
    const opened = appReducer(initialState, { type: 'OPEN_TAB', payload: { collectionId: 'c1', item } });
    const next = appReducer(opened, { type: 'OPEN_TAB', payload: { collectionId: 'c1', item, response: resp } });
    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0].response).toBe(resp);
    const again = appReducer(next, { type: 'OPEN_TAB', payload: { collectionId: 'c1', item } });
    expect(again.response).toBe(resp);
  });

  it('derives stable example ids from the item id and position', () => {
    const col = { _id: 'c1', info: { name: 'C', schema: '' }, item: [
      { id: 'i1', name: 'R', request: { method: 'GET', url: { raw: '' } }, response: [{ name: 'a' }, { name: 'b' }] },
    ] } as never;
    const next = appReducer(initialState, { type: 'ADD_COLLECTION', payload: col });
    expect(next.collections[0].item[0].response!.map(e => e.id)).toEqual(['i1:ex0', 'i1:ex1']);
  });
});

describe('APPLY_AGENT_CHANGES', () => {
  it('refreshes the open tabs from the changed collections and keeps Mongo tabs and the terminal', () => {
    const item = { id: 'r1', name: 'One', request: { method: 'GET', url: 'old' } } as unknown as CollectionItem;
    const col = { _id: 'c1', info: { name: 'A' }, item: [item] };
    const tab = { id: 't1', collectionId: 'c1', item, response: null, isLoading: false };
    const state = { ...initialState, collections: [col], tabs: [tab], activeTabId: 't1', terminalSession: { connected: true, sessionId: 's', cwd: '/', shell: 'sh', pid: 1, exitCode: null } } as unknown as AppState;
    const data = { ...emptyWorkspaceData, collections: [{ ...col, item: [{ ...item, request: { method: 'GET', url: 'new' } }] }] } as unknown as WorkspaceData;
    const next = appReducer(state, { type: 'APPLY_AGENT_CHANGES', payload: data });
    expect((next.tabs[0].item as any).request.url).toBe('new');
    expect(next.terminalSession.connected).toBe(true);
    expect(next.activeTabId).toBe('t1');
    expect(next.tabs[0].agentRev).toBe(1); // the editor drops its cached copy of this request
  });

  it('does not bump agentRev on a tab whose request did not change', () => {
    const item = { id: 'r1', name: 'One', request: { method: 'GET', url: 'same' } } as unknown as CollectionItem;
    const col = { _id: 'c1', info: { name: 'A' }, item: [item] };
    const state = { ...initialState, collections: [col], tabs: [{ id: 't1', collectionId: 'c1', item, response: null, isLoading: false }] } as unknown as AppState;
    const next = appReducer(state, { type: 'APPLY_AGENT_CHANGES', payload: { ...emptyWorkspaceData, collections: [JSON.parse(JSON.stringify(col))] } as unknown as WorkspaceData });
    expect(next.tabs[0].agentRev).toBeUndefined();
  });

  it('follows a request moved to another collection', () => {
    const item = { id: 'r1', name: 'One', request: { method: 'GET', url: 'same' } } as unknown as CollectionItem;
    const from = { _id: 'c1', info: { name: 'A' }, item: [item] };
    const to = { _id: 'c2', info: { name: 'B' }, item: [] as CollectionItem[] };
    const state = { ...initialState, collections: [from, to], tabs: [{ id: 't1', collectionId: 'c1', item, response: null, isLoading: false }], activeTabId: 't1', activeRequest: { collectionId: 'c1', item } } as unknown as AppState;
    const next = appReducer(state, { type: 'APPLY_AGENT_CHANGES', payload: { ...emptyWorkspaceData, collections: [{ ...from, item: [] }, { ...to, item: [item] }] } as unknown as WorkspaceData });
    expect(next.tabs[0].collectionId).toBe('c2');
    expect(next.activeRequest?.collectionId).toBe('c2');
    expect(next.tabs[0].agentRev).toBe(1);
  });

  it('keeps the selected database connection while it still exists', () => {
    const dbs = [{ _id: 'd1' }, { _id: 'd2' }] as any;
    const state = { ...initialState, databases: dbs, activeDatabaseId: 'd2' } as unknown as AppState;
    const keep = appReducer(state, { type: 'APPLY_AGENT_CHANGES', payload: { ...emptyWorkspaceData, databases: dbs } as unknown as WorkspaceData });
    expect(keep.activeDatabaseId).toBe('d2');
    const gone = appReducer(state, { type: 'APPLY_AGENT_CHANGES', payload: { ...emptyWorkspaceData, databases: [dbs[0]], activeDatabaseId: 'd1' } as unknown as WorkspaceData });
    expect(gone.activeDatabaseId).toBe('d1');
  });
});
