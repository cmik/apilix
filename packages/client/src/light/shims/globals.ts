// Runs first in the script Worker: the few Node globals script-runtime expects.
import { Buffer } from 'buffer';

const g = globalThis as Record<string, unknown>;
g.Buffer ??= Buffer;
g.setImmediate ??= (fn: (...a: unknown[]) => void, ...args: unknown[]) => setTimeout(fn, 0, ...args);
// never over a real `process` (tests, Node): only where there is none
// only in the script Worker: a page must not get a fake `process` (libraries test for it)
if (typeof self !== 'undefined' && typeof (self as unknown as { document?: unknown }).document === 'undefined') g.process ??= {
  env: { APILIX_SCHEMA_NO_WORKER: '1' },
  // process.on('unhandledRejection', ...) is how script-runtime hears about a rejection nobody handles
  on(event: string, fn: (reason: unknown, promise: Promise<unknown>) => void) {
    if (event === 'unhandledRejection') {
      self.addEventListener('unhandledrejection', (e) => {
        e.preventDefault();
        const { reason, promise } = e as PromiseRejectionEvent;
        // script-runtime throws for a rejection it cannot attribute (that is Node's default); here every promise of a
        // script is of the Worker's own realm, so such a rejection is the script's: scriptWorker reports it
        try { fn(reason, promise); } catch { (g.__apilixUnhandled as ((r: unknown) => void) | undefined)?.(reason); }
      });
    }
  },
};
