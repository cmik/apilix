import { describe, it, expect } from 'vitest';
import { diffRuns } from '@apilix/core/run-diff';
import { collectFailedPairs } from '@apilix/core/rerun-select';
import { buildRunReport, exportRunReport, reportFileName } from './runReportExport';
import type { SavedRunnerRun } from '../types';

function result(over: Record<string, unknown> = {}) {
  return {
    requestId: 'r1', name: 'Login', method: 'POST', url: 'http://x/login',
    resolvedUrl: 'http://x/login?api_key=SECRETKEY',
    requestHeaders: { Authorization: 'Bearer TOPSECRET' },
    status: 200, statusText: 'OK', responseTime: 120, body: '{"token":"RESPTOKEN"}',
    testResults: [{ name: 'is ok', passed: true }],
    ...over,
  };
}

function run(over: Partial<SavedRunnerRun> = {}): SavedRunnerRun {
  return {
    id: 'run-1', name: 'Nightly: smoke/1', collectionId: 'c1', collectionName: 'My API', timestamp: Date.UTC(2026, 0, 1, 12),
    iterations: [{ iteration: 1, dataRow: { user: 'alice', password: 'ROWPASS' }, results: [
      result(),
      result({ requestId: 'r2', name: 'Broken', status: 500, testResults: [{ name: 'is ok', passed: false, error: 'Status 500' }] }),
    ] }],
    config: { collectionId: 'c1', selectedRequestIds: [], executionOrder: [], iterations: 1, delay: 0, executeChildRequests: false, conditionalExecution: true, environmentName: 'staging', maxRetries: 2 },
    summary: { requests: 2, passed: 1, failed: 1, errors: 0 },
    ...over,
  } as unknown as SavedRunnerRun;
}

describe('buildRunReport', () => {
  it('has the shape of the CLI json report and recomputes the summary', () => {
    const r = buildRunReport(run(), '1.2.3') as Record<string, any>;
    expect(r).toMatchObject({ schemaVersion: 1, tool: 'apilix', version: '1.2.3', runId: 'run-1', collectionName: 'My API', environmentName: 'staging', finishedAt: '2026-01-01T12:00:00.000Z' });
    expect(r.summary).toMatchObject({ requests: 2, passed: 1, failed: 1, errors: 0 });
    expect(r.config).toMatchObject({ maxRetries: 2, iterations: 1 });
  });

  it('keeps the run-level errors and the stopped flag, and the html verdict follows', () => {
    const clean = buildRunReport(run(), '1') as Record<string, any>;
    expect(clean.errors).toEqual([]);
    expect(clean.stopped).toBe(false);
    const bad = run({ errors: ['Run timed out'], stopped: true });
    const r = buildRunReport(bad, '1') as Record<string, any>;
    expect(r.errors).toEqual(['Run timed out']);
    expect(r.stopped).toBe(true);
    const passing = run({ iterations: [{ iteration: 1, dataRow: {}, results: [result()] }] as any, errors: ['Run timed out'], stopped: true });
    const html = exportRunReport(passing, 'html', { appVersion: '1' }).content;
    expect(html).toContain('Run timed out');
    expect(html).toContain('Stopped before the end');
    expect(html).toContain('badge failed">failed');
    expect(exportRunReport(passing, 'junit', { appVersion: '1' }).content).toContain('Run Errors');
  });

  it('does not invent a start time or a duration', () => {
    const r = buildRunReport(run(), '1') as Record<string, unknown>;
    expect('durationMs' in r).toBe(false);
    expect('startedAt' in r).toBe(false);
  });

  it('adds the budgets only when the run had some', () => {
    expect((buildRunReport(run(), '1') as any).budgets).toBeUndefined();
    const withBudget = run({ config: { ...run().config, budgetMaxMs: 100, budgetP95Ms: 50 } });
    const b = (buildRunReport(withBudget, '1') as any).budgets;
    expect(b).toMatchObject({ maxMs: 100, p95Ms: 50, p95Breached: true });
  });

  it('is usable by the same logic as "apilix compare" and "--rerun-failed"', () => {
    const r = buildRunReport(run(), '1') as any;
    const head = run({ iterations: [{ iteration: 1, dataRow: {}, results: [result(), result({ requestId: 'r2', name: 'Broken' })] }] } as any);
    const diff = diffRuns(r, buildRunReport(head, '1'));
    expect(diff.summary.fixed).toBe(1);
    const failed = collectFailedPairs(r.iterations, [{ id: 'r1' }, { id: 'r2' }]);
    expect(failed.pairs).toEqual([{ iteration: 1, requestId: 'r2' }]);
  });
});

describe('exportRunReport', () => {
  it('masks credentials in html and json by default', () => {
    for (const format of ['html', 'json'] as const) {
      const f = exportRunReport(run(), format, { appVersion: '1' });
      for (const s of ['TOPSECRET', 'SECRETKEY', 'RESPTOKEN', 'ROWPASS']) expect(f.content, `${format} leaked ${s}`).not.toContain(s);
    }
  });

  it('keeps them when asked', () => {
    const html = exportRunReport(run(), 'html', { appVersion: '1', includeCredentials: true }).content;
    expect(html).toContain('TOPSECRET');
    const json = exportRunReport(run(), 'json', { appVersion: '1', includeCredentials: true }).content;
    expect(JSON.parse(json).iterations[0].results[0].requestHeaders.Authorization).toBe('Bearer TOPSECRET');
  });

  it('returns the right mime type and extension per format', () => {
    expect(exportRunReport(run(), 'html', { appVersion: '1' })).toMatchObject({ mime: 'text/html', extension: 'html' });
    expect(exportRunReport(run(), 'json', { appVersion: '1' })).toMatchObject({ mime: 'application/json', extension: 'json' });
    const junit = exportRunReport(run(), 'junit', { appVersion: '1' });
    expect(junit).toMatchObject({ mime: 'application/xml', extension: 'junit.xml' });
    expect(junit.content).toContain('<testsuites name="My API"');
    expect(junit.content).toContain('<failure');
  });

  it('a masked json report can still be re-run and compared (ids are kept)', () => {
    const json = JSON.parse(exportRunReport(run(), 'json', { appVersion: '1' }).content);
    expect(json.iterations[0].results.map((x: any) => x.requestId)).toEqual(['r1', 'r2']);
  });
});

describe('exportRunReport with an unstable-requests analysis', () => {
  it('adds the section to the html report only', () => {
    const flaky = { runs: 5, minRuns: 3, summary: {}, items: [{ name: 'Wobbly', method: 'GET', url: 'u', status: 'flaky', failures: 2, observations: 5, failRate: 0.4, retriedPasses: 0, lastOutcome: 'pass', tests: [] }] } as never;
    const html = exportRunReport(run(), 'html', { appVersion: '1', flaky }).content;
    expect(html).toContain('Unstable requests over 5 runs');
    expect(html).toContain('Wobbly');
    expect(exportRunReport(run(), 'html', { appVersion: '1' }).content).not.toContain('Unstable requests');
    expect(exportRunReport(run(), 'json', { appVersion: '1', flaky }).content).not.toContain('Wobbly');
  });
});

describe('reportFileName', () => {
  it('is safe on every file system', () => {
    expect(reportFileName(run(), 'html')).toBe('My API - Nightly_ smoke_1.html');
    expect(reportFileName(run({ collectionName: '', name: '///' }), 'json')).toBe('run - ___.json');
  });

  it('does not repeat the collection name when the run name starts with it', () => {
    const f = (collectionName: string, name: string) => reportFileName(run({ collectionName, name }), 'html');
    expect(f('Shop', 'Shop \u2013 21:33:42')).toBe('Shop - 21_33_42.html');
    expect(f('Shop', 'shop - nightly')).toBe('Shop - nightly.html');
    expect(f('Shop', 'Shop')).toBe('Shop.html');
    expect(f('Shop', 'Shop \u2013 ')).toBe('Shop.html');
    expect(f('Shop', 'Shopping list')).toBe('Shop - Shopping list.html'); // only a whole-word prefix counts
    expect(f('Shop', 'Nightly Shop')).toBe('Shop - Nightly Shop.html');
  });
});
