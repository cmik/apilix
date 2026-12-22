/**
 * The local agent of the web version: the Apilix server running on this machine, which the site calls for what a
 * browser cannot do (databases, cookies jar, proxy, TLS, mock server, schedules...). Chosen by the user: an address
 * and the access token the agent printed at start. Both stay in this browser only (localStorage).
 * With an agent, the web version behaves like the local web app: every server call goes to it.
 */
const KEY = 'apilix.agent';
const EVENT = 'apilix-agent-change';

export interface Agent { url: string; token: string }

/** Only a plain origin, over http(s): no path, no credentials, nothing the page could be tricked into calling. */
export function normalizeAgentUrl(input: string): string | null {
  try {
    const u = new URL(input.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return null;
    return u.origin;
  } catch { return null; }
}

export function getAgent(): Agent | null {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<Agent>;
    const url = typeof v.url === 'string' ? normalizeAgentUrl(v.url) : null;
    return url && typeof v.token === 'string' && v.token ? { url, token: v.token } : null;
  } catch { return null; }
}

export function setAgent(agent: Agent | null): void {
  if (agent) {
    const url = normalizeAgentUrl(agent.url);
    if (!url || !agent.token.trim()) throw new Error('The agent needs an address like http://127.0.0.1:3001 and its access token.');
    localStorage.setItem(KEY, JSON.stringify({ url, token: agent.token.trim() }));
  } else localStorage.removeItem(KEY);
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
