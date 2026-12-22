import { getAgent } from './agent';

/**
 * "Light" mode: Apilix without its local server. Requests are sent by the browser itself (fetch), so the
 * target API has to allow cross-origin calls (CORS). Chosen at build time: `VITE_APILIX_LIGHT=1`.
 * Prototype: plain HTTP requests only (see webEngine.ts for what is and is not supported).
 * Only executeRequest() is wired: the Runner, load tests, schedules and the other server-backed calls of api.ts
 * still expect a server and fail in this build until they are gated or replaced.
 */
export const isLightMode = (): boolean => import.meta.env.VITE_APILIX_LIGHT === '1';

/**
 * The web version with nothing to talk to: no local agent chosen. With an agent (see agent.ts) the app behaves like
 * the local web app and every server call goes to it. Needs getAgent, imported lazily-free (a few lines, no cycle).
 */
export const isWebOnly = (): boolean => isLightMode() && !getAgent();

/** What a call to the local server fails with in the web version: it has none. Callers see it like a server that is down. */
export class WebVersionError extends Error {
  constructor(what = 'This') {
    super(`${what} is not available in the web version of Apilix. Use the desktop app or run the local server.`);
    this.name = 'WebVersionError';
  }
}
