// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAgent, getSavedAgentUrl, setAgent, normalizeAgentUrl, toAgentUrl, onAgentChange } from './agent';
import { isWebOnly } from './mode';
import { apiFetch, serverToken } from '../utils/serverAuth';

afterEach(() => { localStorage.clear(); sessionStorage.clear(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('local agent of the web version', () => {
  it('keeps only a plain http(s) origin', () => {
    expect(normalizeAgentUrl('http://127.0.0.1:3001/')).toBe('http://127.0.0.1:3001');
    for (const bad of ['javascript:alert(1)', 'http://u:p@h', 'http://h/path', 'http://h/?q=1', 'h:3001', '']) expect(normalizeAgentUrl(bad)).toBeNull();
  });

  it('stores the address and token, tells listeners, refuses an incomplete one, and forgets', () => {
    const seen = vi.fn();
    const off = onAgentChange(seen);
    expect(getAgent()).toBeNull();
    expect(() => setAgent({ url: 'nope', token: 'x' })).toThrow();
    expect(() => setAgent({ url: 'http://127.0.0.1:3001', token: ' ' })).toThrow();
    setAgent({ url: 'http://127.0.0.1:3001/', token: ' tok ' });
    expect(getAgent()).toMatchObject({ url: 'http://127.0.0.1:3001', token: 'tok' });
    setAgent(null);
    expect(getAgent()).toBeNull();
    expect(seen).toHaveBeenCalledTimes(2);
    off();
  });

  it('a damaged stored value is no agent', () => {
    localStorage.setItem('apilix.agent', '{"url":"http://h/x","token":"t"}');
    expect(getAgent()).toBeNull();
    localStorage.setItem('apilix.agent', 'not json');
    expect(getAgent()).toBeNull();
  });

  it('with an agent the web version calls it, with its token; without one it still fails at once', async () => {
    vi.stubEnv('VITE_APILIX_LIGHT', '1');
    await expect(apiFetch('/api/health')).rejects.toThrow(/web version/);
    expect(isWebOnly()).toBe(true);
    setAgent({ url: 'http://127.0.0.1:3001', token: 'tok' });
    expect(isWebOnly()).toBe(false);
    expect(serverToken()).toBe('tok');
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    await apiFetch('/api/schedules');
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:3001/api/schedules');
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ 'X-Apilix-Token': 'tok' });
    // only the app's own /api address is redirected, never another URL
    expect(toAgentUrl('https://example.com/api/x')).toBe('https://example.com/api/x');
  });
});

describe('token storage', () => {
  it('stays in the tab unless the user asks to remember it', () => {
    setAgent({ url: 'http://127.0.0.1:3001', token: 'tok' });
    expect(localStorage.getItem('apilix.agent')).not.toContain('tok');
    expect(getAgent()).toMatchObject({ token: 'tok', remember: false });
    sessionStorage.clear();
    expect(getAgent()).toBeNull(); // a new tab: the token is gone
    setAgent({ url: 'http://127.0.0.1:3001', token: 'tok', remember: true });
    sessionStorage.clear();
    expect(getAgent()).toMatchObject({ token: 'tok', remember: true });
  });

  it('the address outlives the token: a new tab still knows it, and a change of storage is seen at once', () => {
    setAgent({ url: 'http://127.0.0.1:3011', token: 'tok' });
    expect(getAgent()?.token).toBe('tok');
    sessionStorage.clear(); // a new tab: the token stayed in the first one
    expect(getAgent()).toBeNull();
    expect(getSavedAgentUrl()).toBe('http://127.0.0.1:3011');
    sessionStorage.setItem('apilix.agent', 'other');
    expect(getAgent()?.token).toBe('other');
    setAgent(null);
    expect(getSavedAgentUrl()).toBeNull();
  });
});
