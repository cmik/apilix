import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SavedRunnerRun } from '../types';

const checkConformance = vi.fn();
vi.mock('../api', () => ({ checkConformance: (...a: unknown[]) => checkConformance(...a) }));

import { conformanceOfRun, MAX_CONFORMANCE_BODY_CHARS, MAX_CONFORMANCE_RESULTS, MAX_CONFORMANCE_TOTAL_CHARS, resultsForConformance } from './openApiConformance';

const result = (over: Record<string, unknown> = {}) => ({ requestId: 'r1', name: 'One', method: 'GET', url: '{{b}}/users/1', resolvedUrl: 'http://h/redirected', status: 200, statusText: 'OK', responseTime: 3, headers: { 'content-type': 'application/json' }, body: '{"id":1}', testResults: [], error: null, ...over });
const run = (...results: unknown[]) => ({ id: 'run1', name: 'Run', collectionId: 'c1', collectionName: 'Shop', timestamp: 1, iterations: [{ iteration: 1, dataRow: {}, results }], config: {}, summary: {} }) as unknown as SavedRunnerRun;

beforeEach(() => checkConformance.mockReset());

describe('openApiConformance', () => {
  it('keeps the responses that have a status and a body, with the URL as written in the request', () => {
    const { results, left } = resultsForConformance(run(result(), result({ body: '' }), result({ body: undefined }), result({ status: 0 }), result({ name: 'Two', requestId: undefined })));
    expect(left).toBe(0);
    expect(results.map(r => r.name)).toEqual(['One', 'Two']);
    expect(results[0]).toMatchObject({ requestId: 'r1', method: 'GET', url: '{{b}}/users/1', status: 200, body: '{"id":1}' });
    expect(results[1]).not.toHaveProperty('requestId');
    expect(JSON.stringify(results)).not.toContain('redirected');
  });

  it('sends at most what the server accepts and says how many were left out', () => {
    const many = Array.from({ length: MAX_CONFORMANCE_RESULTS + 7 }, (_, i) => result({ name: `n${i}` }));
    const { results, left } = resultsForConformance(run(...many));
    expect(results).toHaveLength(MAX_CONFORMANCE_RESULTS);
    expect(left).toBe(7);
  });

  it('leaves out a body the server would refuse instead of losing the whole check, and respects the total size', () => {
    const big = result({ name: 'big', body: 'x'.repeat(MAX_CONFORMANCE_BODY_CHARS + 1) });
    const { results, left, tooLarge } = resultsForConformance(run(big, result({ name: 'ok' })));
    expect(results.map(r => r.name)).toEqual(['ok']);
    expect(tooLarge).toBe(1);
    expect(left).toBe(0);

    const chunk = 'y'.repeat(MAX_CONFORMANCE_BODY_CHARS);
    const many = Array.from({ length: Math.ceil(MAX_CONFORMANCE_TOTAL_CHARS / MAX_CONFORMANCE_BODY_CHARS) + 2 }, (_, i) => result({ name: `m${i}`, body: chunk }));
    const budget = resultsForConformance(run(...many));
    expect(budget.results.reduce((n, r) => n + (r.body?.length ?? 0), 0)).toBeLessThanOrEqual(MAX_CONFORMANCE_TOTAL_CHARS);
    expect(budget.left).toBeGreaterThan(0);
    expect(budget.results.length + budget.left).toBe(many.length);
  });

  it('sends the parsed specification and the responses to the server', async () => {
    checkConformance.mockResolvedValue({ entries: [], violations: [], summary: { checked: 1 } });
    const out = await conformanceOfRun('openapi: 3.0.3\npaths: {}\n', run(result()));
    expect(checkConformance).toHaveBeenCalledTimes(1);
    expect(checkConformance.mock.calls[0][0]).toMatchObject({ openapi: '3.0.3' });
    expect(checkConformance.mock.calls[0][1]).toHaveLength(1);
    expect(out.left).toBe(0);
    expect(out.tooLarge).toBe(0);
    await expect(conformanceOfRun('{ nope', run(result()))).rejects.toThrow(/neither valid JSON nor valid YAML/);
  });
});
