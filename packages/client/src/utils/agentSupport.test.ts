import { describe, it, expect } from 'vitest';
import { allowLog, parseAgentLog, parseAgentConsole } from './agentSupport';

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

describe('what an agent run shows in the console', () => {
  const line = { method: 'GET', url: 'https://api.test/x?k=1', name: 'Echo', status: 200, statusText: 'OK', durationMs: 12.4, size: 40, error: null,
    tests: [{ name: 'ok', passed: true, error: null }, { name: 'later', passed: null, error: null }, { name: 'bad', passed: false, error: 'nope' }],
    logs: [{ level: 'log', message: 'hello' }, { level: 'weird', message: 'x' }] };

  it('builds entries marked as the agent\'s, with no header and no body', () => {
    const [e] = parseAgentConsole({ console: [{ ...line, requestHeaders: { Authorization: 'x' }, body: 'secret body', headers: { a: 'b' } }] }, 1000);
    expect(e.source).toBe('agent');
    expect([e.method, e.url, e.response?.status, e.response?.responseTime]).toEqual(['GET', 'https://api.test/x?k=1', 200, 12]);
    expect(e.requestHeaders).toEqual([]);
    expect(e.response?.headers).toEqual({});
    expect(e.response?.body).toBe('');
    expect(e.response?.testResults.map((t) => [t.name, t.passed, !!t.skipped])).toEqual([['ok', true, false], ['later', null, true], ['bad', false, false]]);
    expect(e.scriptLogs).toEqual([{ level: 'log', args: ['hello'] }, { level: 'log', args: ['x'] }]);
  });

  it('refuses what is not a list of lines, bounds it and drops a bad method', () => {
    expect(parseAgentConsole({})).toEqual([]);
    expect(parseAgentConsole({ console: 'x' })).toEqual([]);
    expect(parseAgentConsole({ console: Array.from({ length: 80 }, () => line) })).toHaveLength(50);
    expect(parseAgentConsole({ console: [{ ...line, method: 'get /x' }, 7, null] }).map((e) => e.method)).toEqual(['?']);
    expect(parseAgentConsole({ console: [{ ...line, status: 'x', error: 'Boom' }] })[0].response?.error).toBe('Boom');
  });

  it('keeps the order of the run when the entries are added newest first', () => {
    const list = parseAgentConsole({ console: [{ ...line, name: 'a' }, { ...line, name: 'b' }] }, 5000);
    expect(list[1].timestamp).toBeGreaterThan(list[0].timestamp);
  });
});
