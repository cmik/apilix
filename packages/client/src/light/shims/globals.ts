// Runs first in the script Worker: the few Node globals script-runtime expects.
import { Buffer } from 'buffer';

const g = globalThis as Record<string, unknown>;
g.Buffer = Buffer;
g.setImmediate = (fn: (...a: unknown[]) => void, ...args: unknown[]) => setTimeout(fn, 0, ...args);
g.process = {
  env: { APILIX_SCHEMA_NO_WORKER: '1' },
  // process.on('unhandledRejection', ...) is how script-runtime hears about a rejection nobody handles
  on(event: string, fn: (reason: unknown, promise: Promise<unknown>) => void) {
    if (event === 'unhandledRejection') self.addEventListener('unhandledrejection', (e) => { e.preventDefault(); fn((e as PromiseRejectionEvent).reason, (e as PromiseRejectionEvent).promise); });
  },
};
