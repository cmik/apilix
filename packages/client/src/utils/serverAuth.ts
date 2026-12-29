import { isWebOnly, WebVersionError } from '../light/mode';
import { getAgent, toAgentUrl } from '../light/agent';
/** Header carrying the per-launch access token (see packages/server/local-access.js). */
export const ACCESS_TOKEN_HEADER = 'X-Apilix-Token';

/** The token the desktop app gave us, if any; without one the server asks for nothing. */
export function serverToken(): string | undefined {
  // the web version: the token of the local agent the user chose
  const agent = getAgent();
  if (agent) return agent.token;
  const token = (window as any).electronAPI?.serverToken;
  if (typeof token === 'string' && token) return token;
  // Web mode: the dev server writes the token of the API server into the page (see vite.config.ts)
  if (typeof document === 'undefined') return undefined;
  return document.querySelector<HTMLMetaElement>('meta[name="apilix-access-token"]')?.content || undefined;
}

/** Headers to add to a call to the local server: the token, when there is one. */
export function authHeaders(): Record<string, string> {
  const token = serverToken();
  return token ? { [ACCESS_TOKEN_HEADER]: token } : {};
}

/** fetch() for the local server. Without a token the call is passed through untouched. */
export function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  // the web version has no server: fail at once instead of asking the host of the page
  if (isWebOnly()) return Promise.reject(new WebVersionError());
  input = toAgentUrl(input);
  const extra = authHeaders();
  if (!Object.keys(extra).length) return fetch(input, init);
  const given = init?.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : Array.isArray(init?.headers) ? Object.fromEntries(init!.headers as [string, string][]) : (init?.headers as Record<string, string> | undefined) ?? {};
  return fetch(input, { ...init, headers: { ...given, ...extra } });
}

/** What the callers of a server-sent event stream use; the browser's EventSource has the same shape. */
export interface EventStream {
  addEventListener(type: string, listener: (e: { data: string }) => void): void;
  onerror: ((this: any, ev: Event) => any) | null;
  close(): void;
}

const RETRY_MS = 3000;

/**
 * A server-sent event stream from the local server. EventSource cannot send a header, so with a token the stream is
 * read with fetch (the token never goes in the address); without one the browser's own EventSource is used.
 * Like EventSource, the fetch version reconnects after a drop and calls onerror each time.
 */
export function openEventStream(url: string): EventStream {
  if (isWebOnly()) {
    // no server to listen to: report the error once, like a stream that could not connect
    let closed = false;
    const none: EventStream = { onerror: null, addEventListener() {}, close() { closed = true; } };
    setTimeout(() => { if (!closed) none.onerror?.(new Event('error')); }, 0);
    return none;
  }
  url = toAgentUrl(url) as string;
  if (!serverToken()) return new EventSource(url);
  const listeners = new Map<string, Array<(e: { data: string }) => void>>();
  const controller = new AbortController();
  const stream: EventStream = {
    onerror: null,
    addEventListener(type, listener) { listeners.set(type, [...(listeners.get(type) ?? []), listener]); },
    close() { controller.abort(); },
  };
  const dispatch = (type: string, data: string) => { for (const l of listeners.get(type) ?? []) l({ data }); };

  async function read() {
    const res = await apiFetch(url, { headers: { Accept: 'text/event-stream' }, signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let type = 'message';
    let data: string[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.search(/\r\n|\n|\r/)) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(buffer.startsWith('\r\n', nl) ? nl + 2 : nl + 1);
        if (line === '') {
          if (data.length) dispatch(type, data.join('\n'));
          type = 'message'; data = [];
        } else if (!line.startsWith(':')) {
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const val = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'event') type = val;
          else if (field === 'data') data.push(val);
        }
      }
    }
  }

  (async () => {
    while (!controller.signal.aborted) {
      try { await read(); } catch { /* dropped or refused */ }
      if (controller.signal.aborted) return;
      stream.onerror?.(new Event('error'));
      await new Promise((r) => setTimeout(r, RETRY_MS));
    }
  })();
  return stream;
}
