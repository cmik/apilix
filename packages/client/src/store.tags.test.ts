import { vi, describe, it, expect } from 'vitest';

vi.mock('./api', () => ({ API_BASE: '/api', executeRequest: vi.fn() }));
vi.mock('./utils/storageDriver', () => ({}));
vi.mock('./utils/snapshotEngine', () => ({}));

import { appReducer, initialState } from './store';
import type { AppState, AppCollection, RequestTab } from './types';

const request = { id: 'r1', name: 'R1', request: { method: 'GET', url: { raw: 'http://x' } } };
function state(): AppState {
  const col: AppCollection = {
    _id: 'c1',
    info: { name: 'C', schema: 'x' },
    item: [{ id: 'f1', name: 'F', item: [request] }],
  };
  const tab = { id: 't1', collectionId: 'c1', item: { ...request, name: 'R1 (unsaved rename)' } } as unknown as RequestTab;
  return { ...initialState, collections: [col], tabs: [tab], activeTabId: 't1', activeRequest: { collectionId: 'c1', item: tab.item } as AppState['activeRequest'] };
}

describe('SET_ITEM_TAGS', () => {
  it('tags a request in the collection and in its open tab, keeping unsaved tab edits', () => {
    const s = appReducer(state(), { type: 'SET_ITEM_TAGS', payload: { collectionId: 'c1', itemId: 'r1', tags: ['Smoke'] } });
    expect(s.collections[0].item[0].item![0].apilix).toEqual({ tags: ['smoke'] });
    expect(s.tabs[0].item.apilix).toEqual({ tags: ['smoke'] });
    expect(s.tabs[0].item.name).toBe('R1 (unsaved rename)');
    expect(s.activeRequest?.item.apilix).toEqual({ tags: ['smoke'] });
  });

  it('tags a folder and clears tags', () => {
    let s = appReducer(state(), { type: 'SET_ITEM_TAGS', payload: { collectionId: 'c1', itemId: 'f1', tags: ['orders'] } });
    expect(s.collections[0].item[0].apilix).toEqual({ tags: ['orders'] });
    s = appReducer(s, { type: 'SET_ITEM_TAGS', payload: { collectionId: 'c1', itemId: 'f1', tags: [] } });
    expect(s.collections[0].item[0].apilix).toBeUndefined();
  });

  it('ignores an unknown collection or item', () => {
    const before = state();
    expect(appReducer(before, { type: 'SET_ITEM_TAGS', payload: { collectionId: 'nope', itemId: 'r1', tags: ['a'] } })).toBe(before);
    expect(appReducer(before, { type: 'SET_ITEM_TAGS', payload: { collectionId: 'c1', itemId: 'nope', tags: ['a'] } })).toBe(before);
  });
});
