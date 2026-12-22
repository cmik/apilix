/**
 * The settings of Settings > Requests that the browser engine honours (the server gets them through POST /settings).
 * Kept apart from the engine so the store can set them without loading it.
 */
export const webSettings = { requestTimeout: 30000, childRequestMaxDepth: 10 };

export function setWebSettings(next: { requestTimeout?: number; childRequestMaxDepth?: number }) {
  if (typeof next.requestTimeout === 'number' && next.requestTimeout >= 0) webSettings.requestTimeout = next.requestTimeout;
  if (typeof next.childRequestMaxDepth === 'number' && next.childRequestMaxDepth >= 0) webSettings.childRequestMaxDepth = next.childRequestMaxDepth;
}
