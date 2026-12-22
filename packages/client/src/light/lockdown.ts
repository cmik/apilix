/**
 * Browser APIs the script Worker does not use are removed once the script runtime is loaded, so nothing a script
 * reaches can use them: storage, caches, code loading, sockets, other workers. Plain HTTP stays (apx.sendRequest
 * sends its own requests from here, like the page's engine does for a request).
 */
export const WORKER_APIS_TO_DROP = [
  'importScripts', 'indexedDB', 'caches', 'WebSocket', 'WebTransport', 'EventSource', 'BroadcastChannel', 'SharedWorker', 'Worker',
];

export function lockDownWorker(target: Record<string, unknown> = self as unknown as Record<string, unknown>): void {
  for (const name of WORKER_APIS_TO_DROP) {
    try { Object.defineProperty(target, name, { value: undefined, configurable: true, writable: true }); } catch { /* not removable here */ }
  }
  const nav = (target as { navigator?: Record<string, unknown> }).navigator;
  if (nav) { try { Object.defineProperty(nav, 'sendBeacon', { value: undefined, configurable: true }); } catch { /* ignore */ } }
}
