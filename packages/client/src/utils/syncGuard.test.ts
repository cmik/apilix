// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { assertUnchangedSince, changedSince, noteWorkspaceState } from './syncGuard';
import { initialState } from '../store';
import type { WorkspaceData } from '../types';

afterEach(() => noteWorkspaceState(null as never));

it('sees what was saved during a sync, not what a sync does not carry', () => {
  const start = { ...initialState, activeWorkspaceId: 'w' };
  const data = start as unknown as WorkspaceData;
  noteWorkspaceState({ ...start, cookieJar: { 'a.test': [] }, collections: [] });
  expect(changedSince('w', data)).toBe(false);
  expect(changedSince('other', data)).toBe(true);
  noteWorkspaceState({ ...start, globalVariables: { a: '1' } });
  expect(() => assertUnchangedSince('w', data)).toThrow(/Sync again/);
});
