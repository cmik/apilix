/**
 * "Light" mode: Apilix without its local server. Requests are sent by the browser itself (fetch), so the
 * target API has to allow cross-origin calls (CORS). Chosen at build time: `VITE_APILIX_LIGHT=1`.
 * Prototype: plain HTTP requests only (see webEngine.ts for what is and is not supported).
 */
export const isLightMode = (): boolean => import.meta.env.VITE_APILIX_LIGHT === '1';
