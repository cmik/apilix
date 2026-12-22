import { describe, expect, it } from 'vitest';
import { lockDownWorker, WORKER_APIS_TO_DROP } from './lockdown';

describe('script Worker lockdown', () => {
  it('removes storage, code loading, sockets and other workers, and keeps HTTP and messaging', () => {
    const fake: Record<string, unknown> = { postMessage: () => 1, setTimeout: () => 2, navigator: { sendBeacon: () => true } };
    for (const n of [...WORKER_APIS_TO_DROP, 'fetch']) fake[n] = () => 'live';
    lockDownWorker(fake);
    for (const n of WORKER_APIS_TO_DROP) expect(fake[n]).toBeUndefined();
    expect((fake.navigator as Record<string, unknown>).sendBeacon).toBeUndefined();
    expect(typeof fake.postMessage).toBe('function');
    expect(typeof fake.setTimeout).toBe('function');
    expect(fake.fetch).toBeDefined(); // apx.sendRequest still needs it
  });
});
