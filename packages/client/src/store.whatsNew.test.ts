// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { appReducer } from './store';
import type { AppState } from './types';

const item = { id: 'r1', name: 'R', request: { method: 'GET', url: { raw: '' }, header: [] } };
const tab = { id: 't1', collectionId: 'c1', item, response: null, isLoading: false };
const base = {
  view: 'runner', tabs: [tab], activeTabId: 't1', activeRequest: { collectionId: 'c1', item }, response: null, isLoading: false,
  collections: [{ _id: 'c1', info: { name: 'C', schema: '' }, item: [item] }],
} as unknown as AppState;
const opened = appReducer(base, { type: 'OPEN_WHATS_NEW', payload: { since: '1.0.0-beta.38' } });

describe("What's new tab", () => {
  it('opens in front, in the request view, without touching the request tabs', () => {
    expect(opened.whatsNew).toEqual({ since: '1.0.0-beta.38', active: true });
    expect(opened.view).toBe('request');
    expect(opened.tabs).toBe(base.tabs);
    expect(opened.activeTabId).toBe('t1');
  });

  it('gives way to a request, even the one already active, and comes back', () => {
    const away = appReducer(opened, { type: 'SET_ACTIVE_TAB', payload: 't1' });
    expect(away.whatsNew).toEqual({ since: '1.0.0-beta.38', active: false, underPreview: false });
    expect(appReducer(opened, { type: 'OPEN_BLANK_TAB' }).whatsNew?.active).toBe(false);
    expect(appReducer(opened, { type: 'PREVIEW_TAB', payload: { collectionId: 'c1', item } }).whatsNew?.active).toBe(false);
    expect(appReducer(away, { type: 'ACTIVATE_WHATS_NEW' }).whatsNew?.active).toBe(true);
  });

  it('comes back after a hover preview, not after one that was kept', () => {
    const other = { ...item, id: 'r2' };
    const preview = appReducer(opened, { type: 'PREVIEW_TAB', payload: { collectionId: 'c1', item: other } });
    expect(preview.whatsNew?.active).toBe(false);
    expect(appReducer(preview, { type: 'CLOSE_PREVIEW_TAB' }).whatsNew?.active).toBe(true);
    const kept = appReducer(preview, { type: 'PROMOTE_TAB', payload: preview.activeTabId! });
    expect(appReducer(kept, { type: 'CLOSE_PREVIEW_TAB' }).whatsNew?.active).toBe(false);
    const gone = appReducer(preview, { type: 'SET_ACTIVE_TAB', payload: 't1' });
    expect(appReducer(gone, { type: 'CLOSE_PREVIEW_TAB' }).whatsNew?.active).toBe(false);
  });

  it('stays in front when the tabs of the last session are restored', () => {
    const next = appReducer({ ...opened, tabs: [] }, { type: 'RESTORE_TAB_SESSION', payload: { tabs: [{ id: 't1', collectionId: 'c1', itemId: 'r1' }], activeTabId: 't1' } });
    expect(next.tabs).toHaveLength(1);
    expect(next.whatsNew?.active).toBe(true);
  });

  it('asked for by hand while open keeps the news of the update; closing removes it', () => {
    expect(appReducer(opened, { type: 'OPEN_WHATS_NEW', payload: { since: null } }).whatsNew?.since).toBe('1.0.0-beta.38');
    expect(appReducer(opened, { type: 'CLOSE_WHATS_NEW' }).whatsNew).toBeNull();
  });
});
