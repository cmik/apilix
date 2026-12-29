import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const api = vi.hoisted(() => ({ sent: new Set<() => void>(), fetchRenewedTokens: vi.fn(), API_BASE: '/api', executeRequest: vi.fn() }));
vi.mock('../api', () => ({ ...api, onRequestsSent: (l: () => void) => { api.sent.add(l); return () => api.sent.delete(l); } }));

import { announceRenewal, registerOAuthHolder, saveRenewedTokens } from './oauthRenewals';
import { mayBeRenewed, oauthConfigsOf, renewCollections, renewConfig, withLatestTokens, withoutTokens, onlyTokensChanged } from './oauthTokens';
import { appReducer } from '../store';
import type { AppCollection, AppState, OAuth2Config } from '../types';

const config = (more: Partial<OAuth2Config> = {}): OAuth2Config => ({ grantType: 'authorization_code', clientId: 'c', clientSecret: 's', tokenUrl: 'https://p.test/token', refreshToken: 'R1', accessToken: 'A0', expiresAt: 1, ...more });
const tokens = { accessToken: 'A1', refreshToken: 'R2', expiresAt: Date.now() + 3_600_000, tokensAt: 5000 };
const auth = (c = config()) => ({ type: 'oauth2' as const, oauth2: c });
const collection = (): AppCollection => ({
  _id: 'c1', info: { name: 'C' }, auth: auth(),
  item: [
    { id: 'f', name: 'F', auth: auth(), item: [{ id: 'r', name: 'R', request: { method: 'GET', url: { raw: 'x' }, auth: auth() } }] },
    { id: 'o', name: 'O', request: { method: 'GET', url: { raw: 'x' }, auth: auth(config({ clientId: 'other' })) } },
  ],
} as unknown as AppCollection);

describe('which settings follow a renewal', () => {
  it('an expired or missing token with a refresh token, never one held by a variable', () => {
    expect(mayBeRenewed(config())).toBe(true);
    expect(mayBeRenewed(config({ accessToken: undefined }))).toBe(true);
    expect(mayBeRenewed(config({ expiresAt: tokens.expiresAt }))).toBe(false);
    expect(mayBeRenewed(config({ refreshToken: undefined }))).toBe(false);
    expect(mayBeRenewed(config({ refreshToken: '{{rt}}' }))).toBe(false);
    expect(mayBeRenewed(config({ accessToken: '{{at}}' }))).toBe(false);
  });

  it('leaves alone what the user changed since the question', () => {
    const renewals = [{ from: config(), tokens }];
    expect(renewConfig(config(), renewals)).toMatchObject(tokens);
    const signedIn = config({ refreshToken: 'R9', accessToken: 'A9', expiresAt: tokens.expiresAt });
    expect(renewConfig(signedIn, renewals)).toBe(signedIn);
    const variable = config({ refreshToken: '{{rt}}' });
    expect(renewConfig(variable, [{ from: variable, tokens }])).toBe(variable);
    const typed = config({ refreshToken: 'mine' });
    expect(renewConfig(typed, renewals)).toBe(typed);
  });
});

describe('settings that share a refresh token', () => {
  it('all get the new one, the access token only for the same scopes', () => {
    const renewals = [{ from: config({ scopes: ['read'] }), tokens }];
    expect(renewConfig(config({ scopes: ['read', 'write'] }), renewals)).toMatchObject({ refreshToken: 'R2', accessToken: 'A0', expiresAt: 1 });
    expect(renewConfig(config({ scopes: ['read'] }), renewals)).toMatchObject(tokens);
  });

  it('even while their access token still holds, which a later one does not lose', () => {
    const later = tokens.expiresAt + 1000;
    expect(renewConfig(config({ expiresAt: later }), [{ from: config(), tokens }])).toMatchObject({ refreshToken: 'R2', accessToken: 'A0', expiresAt: later });
  });

  it('also when one writes the client with variables', () => {
    const renewals = [{ from: config({ tokenUrl: '{{base}}/token' }), tokens }];
    expect(renewConfig(config(), renewals)).toMatchObject(tokens);
    expect(renewConfig(config({ clientId: 'other' }), renewals)).toMatchObject({ refreshToken: 'R1' });
  });

  it('follow the same tokens given for longer', () => {
    const same = { ...tokens, accessToken: 'A0', refreshToken: 'R1' };
    expect(renewConfig(config(), [{ from: config(), tokens: same }])).toMatchObject({ accessToken: 'A0', expiresAt: tokens.expiresAt });
  });

  it('are told when the user refreshes one of them', () => {
    const apply = vi.fn();
    const off = registerOAuthHolder({ configs: () => [], apply });
    announceRenewal(config(), tokens);
    announceRenewal(config({ refreshToken: '{{rt}}' }), tokens);
    off();
    expect(apply.mock.calls).toEqual([[[{ from: config(), tokens }]]]);
  });
});

describe('withLatestTokens', () => {
  const renewed = () => renewCollections([collection()], [{ from: config(), tokens }]);

  it('gives both versions the tokens obtained last', () => {
    for (const [a, b] of [withLatestTokens([collection()], renewed()), withLatestTokens(renewed(), [collection()])]) {
      expect(a).toEqual(renewed());
      expect(b).toEqual(renewed());
    }
  });

  it('knows a renewal by when it came, even with the same expiry', () => {
    const first = renewCollections([collection()], [{ from: config({ scopes: ['other'] }), tokens }]);
    expect(first[0].auth?.oauth2).toMatchObject({ refreshToken: 'R2', expiresAt: 1, tokensAt: 5000 });
    expect(withLatestTokens([collection()], first)[0]).toEqual(first);
  });

  it('a renewal is later than what it replaces, whatever the clocks say', () => {
    const ahead = config({ tokensAt: 9000 });
    expect(renewConfig(ahead, [{ from: ahead, tokens }]).tokensAt).toBe(9001);
  });

  it('gives only the refresh token to settings that differ by their scopes', () => {
    const scoped = [{ ...collection(), item: [], auth: auth(config({ scopes: ['more'] })) }];
    expect(withLatestTokens(scoped, renewed())[0][0].auth?.oauth2).toMatchObject({ scopes: ['more'], refreshToken: 'R2', accessToken: 'A0', expiresAt: 1 });
  });

  it('gives no refresh token of a user to settings that became those of the application', () => {
    const app = [{ ...collection(), item: [], auth: auth(config({ grantType: 'client_credentials', refreshToken: undefined })) }];
    expect(withLatestTokens(app, renewed())[0]).toBe(app);
  });

  it('takes collections as an old snapshot may hold them', () => {
    expect(withLatestTokens([{ _id: 'c1' } as never], renewed())[0]).toEqual([{ _id: 'c1' }]);
  });

  it('leaves a refresh token typed by hand, and settings that differ, as they are', () => {
    const typed = [{ ...collection(), item: [], auth: auth(config({ refreshToken: 'mine', refreshTokenTypedAt: 9 })) }];
    expect(withLatestTokens(typed, renewed())[0]).toBe(typed);
    const other = [{ ...collection(), item: [], auth: auth(config({ clientId: 'new', tokensAt: 9 })) }];
    const before = [collection()];
    expect(withLatestTokens(before, other)[0]).toBe(before);
  });
});

describe('onlyTokensChanged', () => {
  it('is true for a renewal alone', () => {
    const data = (collections: AppCollection[], more = {}) => ({ collections, environments: [], ...more }) as never;
    const renewed = renewCollections([collection()], [{ from: config(), tokens }]);
    expect(onlyTokensChanged(data([collection()]), data(renewed))).toBe(true);
    expect(onlyTokensChanged(data([collection()]), data(renewed, { environments: [1] }))).toBe(false);
    expect(onlyTokensChanged(data([collection()]), data([{ ...renewed[0], item: [] }]))).toBe(false);
    const same = [collection()];
    expect(onlyTokensChanged(data(same), data(same))).toBe(false);
  });
});

describe('withoutTokens', () => {
  it('sees any change but that of the tokens', () => {
    const text = (c: AppCollection[]) => JSON.stringify(withoutTokens(c));
    expect(text(renewCollections([collection()], [{ from: config(), tokens }]))).toBe(text([collection()]));
    expect(text([{ ...collection(), auth: auth(config({ refreshTokenTypedAt: 9 })) }])).not.toBe(text([collection()]));
  });
});

describe('collections', () => {
  it('saves the tokens on the collection, the folder and the request, and nowhere else', () => {
    const before = [collection()];
    const [after] = renewCollections(before, [{ from: config(), tokens }]);
    const got = oauthConfigsOf([after]);
    expect(got.map(c => c.refreshToken)).toEqual(['R2', 'R2', 'R2', 'R1']);
    expect(after.item[1]).toBe(before[0].item[1]);
    expect(renewCollections(before, [{ from: config({ clientId: 'nobody' }), tokens }])).toBe(before);
  });

  it('the store updates open tabs and the history too, and does not change without a match', () => {
    const c = collection();
    const item = c.item[0].item![0];
    const state = { collections: [c], tabs: [{ id: 't', collectionId: 'c1', item }], activeTabId: 't', requestHistory: [{ id: 'h', requestSnapshot: item }], activeRequest: { collectionId: 'c1', item } } as unknown as AppState;
    const next = appReducer(state, { type: 'SAVE_RENEWED_TOKENS', payload: [{ from: config(), tokens }] });
    expect(next.tabs[0].item.request?.auth?.oauth2).toMatchObject(tokens);
    expect(next.activeRequest?.item.request?.auth?.oauth2).toMatchObject(tokens);
    expect(next.requestHistory[0].requestSnapshot.request?.auth?.oauth2).toMatchObject(tokens);
    expect(next.collections[0].auth?.oauth2).toMatchObject(tokens);
    expect(appReducer(state, { type: 'SAVE_RENEWED_TOKENS', payload: [] })).toBe(state);
  });
});

describe('asking the server', () => {
  let off: () => void;
  const apply = vi.fn();
  beforeEach(() => { api.fetchRenewedTokens.mockReset(); apply.mockReset(); });
  afterEach(() => off?.());

  it('asks once for the same settings after a request, and hands the tokens over', async () => {
    api.fetchRenewedTokens.mockResolvedValue([tokens]);
    off = registerOAuthHolder({ configs: () => [config(), config({ accessToken: 'draft' })], apply });
    api.sent.forEach(l => l());
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(api.fetchRenewedTokens.mock.calls[0][0]).toHaveLength(1);
    expect(apply.mock.calls[0][0][0].tokens).toEqual(tokens);
  });

  it('asks nothing when no token can have been renewed', async () => {
    off = registerOAuthHolder({ configs: () => [config({ expiresAt: tokens.expiresAt })], apply });
    await saveRenewedTokens();
    expect(api.fetchRenewedTokens).not.toHaveBeenCalled();
  });

  it('survives a server that does not answer, and asks again next time', async () => {
    api.fetchRenewedTokens.mockRejectedValueOnce(new Error('down')).mockResolvedValue([null]);
    off = registerOAuthHolder({ configs: () => [config()], apply });
    await saveRenewedTokens();
    await saveRenewedTokens();
    expect(api.fetchRenewedTokens).toHaveBeenCalledTimes(2);
    expect(apply).not.toHaveBeenCalled();
  });

  it('stops listening with the last holder', () => {
    off = registerOAuthHolder({ configs: () => [], apply });
    expect(api.sent.size).toBe(1);
    off();
    expect(api.sent.size).toBe(0);
  });
});
