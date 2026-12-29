// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { assertUnchangedSince, changedSince, noteWorkspaceState, withCurrentTokens } from './syncGuard';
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

it('a token renewed during a sync is not a change of the user', () => {
  const data = (oauth2: object) => ({ ...initialState, activeWorkspaceId: 'w', collections: [{ _id: 'c', info: { name: 'C' }, item: [], auth: { type: 'oauth2', oauth2: { clientId: 'c', ...oauth2 } } }] }) as never;
  noteWorkspaceState(data({ refreshToken: 'R2', expiresAt: 2, tokensAt: 2 }));
  expect(changedSince('w', data({ refreshToken: 'R1', expiresAt: 1 }))).toBe(false);
  expect(changedSince('w', data({ refreshToken: 'R1', expiresAt: 1, clientId: 'x' }))).toBe(true);
  // and what replaces the workspace keeps it
  const used = data({ refreshToken: 'R1', expiresAt: 1 }) as WorkspaceData;
  expect(withCurrentTokens('w', used).collections[0].auth?.oauth2).toMatchObject({ refreshToken: 'R2', tokensAt: 2 });
  expect(withCurrentTokens('other', used)).toBe(used);
});
