import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepSettingsSent } from './serverSettings';

/** A server that may be down, and gets a new instance when it restarts. */
const server = { up: true, accepts: true, instance: 'a', received: [] as string[] };
const answer = (o: unknown) => ({ ok: server.accepts, json: async () => o });
vi.mock('../api', () => ({ API_BASE: '/api' }));
vi.mock('./serverAuth', () => ({
  apiFetch: async (url: string, init?: { method?: string; body?: string }) => {
    if (!server.up) throw new Error('refused');
    if (init?.method === 'POST') server.received.push(`${server.instance}:${init.body}`);
    else expect(url).toBe('/api/settings/instance');
    return answer({ instance: server.instance });
  },
}));

let stop = () => {};
beforeEach(() => { vi.useFakeTimers(); Object.assign(server, { up: true, accepts: true, instance: 'a', received: [] }); });
afterEach(() => { stop(); vi.useRealTimers(); });

describe('keepSettingsSent', () => {
  it('sends once to a server that stays up, and nothing after it is stopped', async () => {
    stop = keepSettingsSent({ n: 1 });
    await vi.advanceTimersByTimeAsync(35000);
    expect(server.received).toEqual(['a:{"n":1}']);
    stop();
    server.instance = 'b';
    await vi.advanceTimersByTimeAsync(35000);
    expect(server.received).toHaveLength(1);
  });

  it('sends when the server comes up after the page, and again when it was restarted', async () => {
    server.up = false;
    stop = keepSettingsSent({ n: 1 });
    await vi.advanceTimersByTimeAsync(5000);
    server.up = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(server.received).toEqual(['a:{"n":1}']);
    server.instance = 'b';
    await vi.advanceTimersByTimeAsync(10000);
    expect(server.received).toEqual(['a:{"n":1}', 'b:{"n":1}']);
  });

  it('does not insist with a server that refuses them', async () => {
    server.accepts = false;
    stop = keepSettingsSent({ n: 1 });
    await vi.advanceTimersByTimeAsync(29000);
    expect(server.received).toHaveLength(3);
  });
});
