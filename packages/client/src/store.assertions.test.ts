import { vi, describe, it, expect } from 'vitest';

vi.mock('./api', () => ({ API_BASE: '/api', executeRequest: vi.fn() }));
vi.mock('./utils/storageDriver', () => ({}));
vi.mock('./utils/snapshotEngine', () => ({}));

import { appReducer, initialState } from './store';
import type { AppState, AppCollection, RequestTab } from './types';

const request = { id: 'r1', name: 'R1', apilix: { tags: ['smoke'] }, request: { method: 'GET', url: { raw: 'http://x' } } };
function state(): AppState {
  const col: AppCollection = { _id: 'c1', info: { name: 'C', schema: 'x' }, item: [{ id: 'f1', name: 'F', item: [request] }] };
  const tab = { id: 't1', collectionId: 'c1', item: { ...request, name: 'R1 (unsaved rename)' } } as unknown as RequestTab;
  return { ...initialState, collections: [col], tabs: [tab], activeTabId: 't1', activeRequest: { collectionId: 'c1', item: tab.item } as AppState['activeRequest'] };
}
const a = [{ type: 'status' as const, op: 'class', value: '2xx' }];

describe('SET_ITEM_ASSERTIONS', () => {
  it('sets the assertions in the collection and the open tab, keeping tags and unsaved edits', () => {
    const s = appReducer(state(), { type: 'SET_ITEM_ASSERTIONS', payload: { collectionId: 'c1', itemId: 'r1', assertions: a } });
    expect(s.collections[0].item[0].item![0].apilix).toEqual({ tags: ['smoke'], assertions: a });
    expect(s.tabs[0].item.apilix).toEqual({ tags: ['smoke'], assertions: a });
    expect(s.tabs[0].item.name).toBe('R1 (unsaved rename)');
    expect(s.activeRequest?.item.apilix).toEqual({ tags: ['smoke'], assertions: a });
  });

  it('drops unusable entries and removes only its own key when emptied', () => {
    let s = appReducer(state(), { type: 'SET_ITEM_ASSERTIONS', payload: { collectionId: 'c1', itemId: 'r1', assertions: [...a, { type: 'json', op: 'exists', path: 'a..b' }] as never } });
    expect(s.collections[0].item[0].item![0].apilix!.assertions).toEqual(a);
    s = appReducer(s, { type: 'SET_ITEM_ASSERTIONS', payload: { collectionId: 'c1', itemId: 'r1', assertions: [] } });
    expect(s.collections[0].item[0].item![0].apilix).toEqual({ tags: ['smoke'] });
  });

  it('ignores an unknown collection or item, and a folder', () => {
    const before = state();
    expect(appReducer(before, { type: 'SET_ITEM_ASSERTIONS', payload: { collectionId: 'nope', itemId: 'r1', assertions: a } })).toBe(before);
    expect(appReducer(before, { type: 'SET_ITEM_ASSERTIONS', payload: { collectionId: 'c1', itemId: 'nope', assertions: a } })).toBe(before);
    expect(appReducer(before, { type: 'SET_ITEM_ASSERTIONS', payload: { collectionId: 'c1', itemId: 'f1', assertions: a } })).toBe(before);
  });
});
