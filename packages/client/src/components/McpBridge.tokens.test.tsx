// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { useReducer } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AppAction, AppState } from '../types';

const h = vi.hoisted(() => ({ ctx: null as unknown as { state: AppState; dispatch: (a: AppAction) => void } }));
vi.mock('../api', () => ({ API_BASE: '/api', startMockServer: vi.fn(), stopMockServer: vi.fn(), readOnlyDatabaseQuery: vi.fn() }));
vi.mock('../utils/snapshotEngine', () => ({ createSnapshot: vi.fn() }));
vi.mock('../store', async (original) => ({ ...(await original<object>()), useApp: () => h.ctx }));

import { appReducer, initialState } from '../store';
import McpBridge from './McpBridge';

afterEach(cleanup);

/** As packages/mcp/src/ops.js computes it, on the document it was given. */
const revisionOf = (doc: unknown) => createHash('sha256').update(JSON.stringify(doc)).digest('hex').slice(0, 16);

const oauth2 = { grantType: 'authorization_code' as const, clientId: 'c', clientSecret: 's', tokenUrl: 'https://p.test/token', refreshToken: 'R1', accessToken: 'A0', expiresAt: 1 };
const start = {
  ...initialState, storageReady: true, activeWorkspaceId: 'w', workspaces: [{ id: 'w', name: 'W' }],
  collections: [{ _id: 'c1', info: { name: 'C', schema: '' }, auth: { type: 'oauth2', oauth2 }, item: [{ id: 'r', name: 'R', request: { method: 'GET', header: [], url: { raw: 'https://a.test' } } }, { id: 'o', name: 'O', request: { method: 'GET', header: [], url: { raw: 'https://o.test' }, auth: { type: 'oauth2', oauth2 } } }] }],
  tabs: [{ id: 't', collectionId: 'c1', item: { id: 'o', name: 'O' } }],
} as unknown as AppState;

it('a token renewed while the user approves a change neither refuses it, nor is lost, nor blocks the undo', async () => {
  let ask: (method: string, params: object) => Promise<any> = async () => null;
  (window as any).electronAPI = {
    mcpGetAccess: async () => ({ enabled: true }),
    mcpOnState: () => () => {},
    mcpOnRequest: (cb: (r: object) => void) => { ask = (method, params) => new Promise((resolve, reject) => { (window as any).electronAPI.mcpRespond = (_: number, r: unknown, e?: object) => (e ? reject(e) : resolve(r)); cb({ reqId: 1, method, params }); }); return () => {}; },
  };
  const dirty = new Set(['t']); // unsaved edits on the request whose token is renewed
  function App() {
    const [state, dispatch] = useReducer(appReducer, start);
    h.ctx = { state, dispatch };
    return <McpBridge dirtyIds={dirty} />;
  }
  render(<App />);
  const read = await ask('workspace.read', { workspaceId: 'w' });
  const doc = JSON.parse(JSON.stringify(read.doc));
  const baseRevision = revisionOf(doc);
  doc.collections[0].item[0].request.url.raw = 'https://b.test';

  const applied = ask('workspace.apply', { workspaceId: 'w', baseRevision, doc, tool: 'update_request' });
  const accept = await screen.findByText('Accept all');
  const renew = (from: object, n: number) => act(async () => h.ctx.dispatch({ type: 'SAVE_RENEWED_TOKENS', payload: [{ from: from as never, tokens: { accessToken: `A${n}`, refreshToken: `R${n + 1}`, expiresAt: 2, tokensAt: n } }] }));
  await renew(oauth2, 1);
  await act(async () => { fireEvent.click(accept); await applied; });
  const now = () => h.ctx.state.collections[0];
  expect(now().item[0].request?.url).toMatchObject({ raw: 'https://b.test' });
  expect(now().auth?.oauth2?.refreshToken).toBe('R2');

  await renew(now().auth!.oauth2!, 2);
  await act(async () => { await new Promise(r => setTimeout(r, 50)); });
  const undo = screen.getByText('Undo') as HTMLButtonElement;
  expect(undo.disabled).toBe(false);
  await act(async () => { fireEvent.click(undo); });
  expect(now().item[0].request?.url).toMatchObject({ raw: 'https://a.test' });
  expect(now().auth?.oauth2?.refreshToken).toBe('R3');
});
