import { getAgent } from './agent';

/**
 * "Light" mode: the web version of Apilix, built with `VITE_APILIX_LIGHT=1`. On its own it has no server: single
 * requests and the Runner run in the browser (fetch, scripts in Workers, the real collection runner), so the target API
 * has to allow cross-origin calls (CORS). Databases, cookie jar, proxy, TLS, mock server and schedules need the local
 * agent (see agent.ts); other server-backed calls fail with a WebVersionError until an agent is chosen.
 * See webEngine.ts for what the browser engine does not support.
 */
export const isLightMode = (): boolean => import.meta.env.VITE_APILIX_LIGHT === '1';

/**
 * The web version with nothing to talk to: no local agent chosen. With an agent (see agent.ts) the app behaves like
 * the local web app and every server call goes to it.
 */
export const isWebOnly = (): boolean => isLightMode() && !getAgent();

/** What a call to the local server fails with in the web version: it has none. Callers see it like a server that is down. */
export class WebVersionError extends Error {
  constructor(what = 'This') {
    super(`${what} is not available in the web version of Apilix. Use the desktop app or run the local server.`);
    this.name = 'WebVersionError';
  }
}
