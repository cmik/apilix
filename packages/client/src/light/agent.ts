/**
 * The local agent of the web version: the Apilix server running on this machine, which the site calls for what a
 * browser cannot do (databases, cookies jar, proxy, TLS, mock server, schedules...). Chosen by the user: an address
 * and the access token the agent printed at start. Both stay in this browser only (localStorage).
 * With an agent, the web version behaves like the local web app: every server call goes to it.
 */
const KEY = 'apilix.agent';
// The token opens the whole local server: by default it lives in this tab only (sessionStorage); the address is kept
// in localStorage, and the token too only if the user asks to be remembered.
const REMEMBER_KEY = 'apilix.agent.remember';
const EVENT = 'apilix-agent-change';

export interface Agent { url: string; token: string; remember?: boolean }

/** Only a plain origin, over http(s): no path, no credentials, nothing the page could be tricked into calling. */
export function normalizeAgentUrl(input: string): string | null {
  try {
    const u = new URL(input.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return null;
    return u.origin;
  } catch { return null; }
}

// Read on every call (the app asks often: each request, each render of a few components), parsed again only when the storage changed.
let lastRaw: string | null = null;
let lastSession: string | null = null;
let lastAgent: Agent | null = null;

export function getAgent(): Agent | null {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(KEY);
    const session = raw && typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(KEY) : null;
    if (raw === lastRaw && session === lastSession) return lastAgent;
    lastRaw = raw; lastSession = session;
    lastAgent = null;
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<Agent>;
    const url = typeof v.url === 'string' ? normalizeAgentUrl(v.url) : null;
    const remembered = typeof v.token === 'string' && v.token ? v.token : '';
    const token = remembered || session || '';
    lastAgent = url && token ? { url, token, remember: !!remembered } : null;
    return lastAgent;
  } catch { return null; }
}

/** The address kept in this browser, even when its token is not (new tab, restart without "Remember"). */
export function getSavedAgentUrl(): string | null {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(KEY);
    const v = raw ? JSON.parse(raw) as Partial<Agent> : null;
    return v && typeof v.url === 'string' ? normalizeAgentUrl(v.url) : null;
  } catch { return null; }
}

export function setAgent(agent: Agent | null): void {
  if (agent) {
    const url = normalizeAgentUrl(agent.url);
    if (!url || !agent.token.trim()) throw new Error('The agent needs an address like http://127.0.0.1:3001 and its access token.');
    const token = agent.token.trim();
    localStorage.setItem(KEY, JSON.stringify(agent.remember ? { url, token } : { url }));
    if (agent.remember) sessionStorage.removeItem(KEY); else sessionStorage.setItem(KEY, token);
  } else { localStorage.removeItem(KEY); sessionStorage.removeItem(KEY); }
  window.dispatchEvent(new Event(EVENT));
}

export function onAgentChange(listener: () => void): () => void {
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}

/** `/api/...` (the address the app uses for its own server) becomes the agent's address when there is one. */
export function toAgentUrl<T extends RequestInfo | URL>(input: T): T | string {
  const agent = getAgent();
  if (!agent || typeof input !== 'string') return input;
  return input.startsWith('/api') ? `${agent.url}${input}` : input;
}
