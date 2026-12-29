// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn(), fetchRenewedTokens: vi.fn(), sent: new Set<() => void>(), disk: {} as Record<string, unknown> }));
vi.mock('../store', () => ({ useApp: () => ({ state: h.state, dispatch: h.dispatch }) }));
vi.mock('../api', () => ({ fetchRenewedTokens: h.fetchRenewedTokens, onRequestsSent: (l: () => void) => { h.sent.add(l); return () => h.sent.delete(l); } }));
vi.mock('../utils/storageDriver', () => ({ readWorkspace: async (id: string) => h.disk[id] ?? null, writeWorkspace: async (id: string, data: unknown) => { h.disk[id] = data; } }));

import OAuthTokenSaver from './OAuthTokenSaver';

afterEach(cleanup);

it('saves the token of a workspace that was left while a run went on', async () => {
  const oauth2 = { grantType: 'authorization_code', clientId: 'c', clientSecret: 's', tokenUrl: 't', refreshToken: 'R1', accessToken: 'A0', expiresAt: 1 };
  const collections = [{ _id: 'c1', info: { name: 'C' }, item: [], auth: { type: 'oauth2', oauth2 } }];
  const base = { storageReady: true, tabs: [], requestHistory: [], workspaces: [{ id: 'a' }, { id: 'b' }] };
  h.disk = { a: { collections }, b: { collections: [] } };
  h.fetchRenewedTokens.mockResolvedValue([null]);
  h.state = { ...base, activeWorkspaceId: 'a', collections };
  const { rerender } = render(<OAuthTokenSaver />);
  h.state = { ...base, activeWorkspaceId: 'b', collections: [] };
  await act(async () => { rerender(<OAuthTokenSaver />); });

  h.fetchRenewedTokens.mockResolvedValue([{ accessToken: 'A1', refreshToken: 'R2', expiresAt: Date.now() + 3_600_000, tokensAt: 5 }]);
  await act(async () => { h.sent.forEach(l => l()); });
  await vi.waitFor(() => expect(h.disk.a).toMatchObject({ collections: [{ auth: { oauth2: { refreshToken: 'R2', accessToken: 'A1' } } }] }));
  expect(h.disk.b).toEqual({ collections: [] });

  // saved: nothing more to ask
  h.fetchRenewedTokens.mockClear();
  await act(async () => { h.sent.forEach(l => l()); });
  expect(h.fetchRenewedTokens).not.toHaveBeenCalled();
});

it('writes the token that was only in the store when the workspace was left', async () => {
  const at = (oauth2: object) => [{ _id: 'c1', info: { name: 'C' }, item: [], auth: { type: 'oauth2', oauth2: { clientId: 'c', ...oauth2 } } }];
  const base = { storageReady: true, tabs: [], requestHistory: [], workspaces: [{ id: 'a' }, { id: 'b' }] };
  h.fetchRenewedTokens.mockResolvedValue([null]); // the test before left an answer
  h.disk = { a: { collections: at({ refreshToken: 'R1' }), other: 1 } };
  h.state = { ...base, activeWorkspaceId: 'a', collections: at({ refreshToken: 'R2', tokensAt: 5 }) };
  const { rerender } = render(<OAuthTokenSaver />);
  h.state = { ...base, activeWorkspaceId: 'b', collections: [] };
  await act(async () => { rerender(<OAuthTokenSaver />); });
  await vi.waitFor(() => expect(h.disk.a).toEqual({ collections: at({ refreshToken: 'R2', tokensAt: 5 }), other: 1 }));
});
