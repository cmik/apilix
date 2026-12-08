import { describe, it, expect } from 'vitest';
import { allowLog, parseAgentLog } from './agentSupport';

describe('what the MCP server reports', () => {
  it('keeps only known fields, and drops a host that carries more than a name', () => {
    const entry = parseAgentLog({
      tool: 'run_request', outcome: 'ok', args: { secret: 'x' }, error: 'a message with spaces',
      runs: [{ method: 'GET', host: 'api.test:8443', status: 200, durationMs: 12.6, passed: 2, failed: -1, error: false, url: 'https://api.test/?k=v', itemId: 'r1' },
        { method: '<b>', host: 'user:pw@api.test/path', status: 5000 }],
    });
    expect(entry?.runs?.[0]).toEqual({ method: 'GET', host: 'api.test:8443', status: 200, durationMs: 13, passed: 2, failed: 0, error: false, collectionId: undefined, itemId: 'r1' });
    expect(entry?.runs?.[1]).toMatchObject({ method: '?', host: '', status: null });
    expect(entry).not.toHaveProperty('args');
    expect(entry).not.toHaveProperty('error');
  });

  it('refuses an unknown tool name or outcome, and a change it did not make itself', () => {
    expect(parseAgentLog({ tool: 'Run Request!', outcome: 'ok' })).toBeNull();
    expect(parseAgentLog({ tool: 'upsert_request', outcome: 'applied' })).toBeNull();
  });

  it('stops listening to a flood', () => {
    const now = 1_000_000;
    const accepted = Array.from({ length: 200 }, () => allowLog(now)).filter(Boolean).length;
    expect(accepted).toBe(120);
    expect(allowLog(now + 61_000)).toBe(true);
  });
});
