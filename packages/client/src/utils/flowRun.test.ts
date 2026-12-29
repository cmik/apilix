import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ApilixFlow, AppCollection } from '../types';

const api = vi.hoisted(() => ({ runFlowStream: vi.fn(), pauseRun: vi.fn(), resumeRun: vi.fn(), stopRun: vi.fn() }));
vi.mock('../api', () => api);
import { applyFlowEvent, clearFlowRun, getFlowRun, isActive, pauseFlowRun, resetFlowRuns, startFlowRun, stopFlowRun, trimBodies, type FlowStep } from './flowRun';
import { buildFlowPayload, type FlowRunSources } from './flowPayload';
import { jsonPaths } from './jsonPaths';

const flow: ApilixFlow = { id: 'f', name: 'F', version: 1, edges: [], nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: { environmentId: 'prod' } }, { id: 'a', type: 'request', x: 0, y: 0, data: { collectionId: 'c1', requestId: 'r' } }] };
const col = (id: string): AppCollection => ({ _id: id, info: { name: id, schema: '' }, item: [], variable: [{ key: 'pin', value: '1', secret: true }] }) as unknown as AppCollection;
const sources = {
  collections: [col('c1'), col('c2')],
  environments: [{ _id: 'dev', name: 'Dev', values: [{ key: 'u', value: 'dev', enabled: true }] }, { _id: 'prod', name: 'Prod', values: [{ key: 'u', value: 'prod', enabled: true }, { key: 'off', value: 'x', enabled: false }, { key: 'key', value: 'k', enabled: true, secret: true }] }],
  activeEnvironmentId: 'dev', globalVariables: { g: '1' }, globalVariableMeta: {}, collectionVariables: { c1: { v: '1' }, c2: { v: '2' } }, cookieJar: {}, databases: [], responseSchemas: [], schemaRunMode: 'warn',
  settings: { allowedDomains: { c1: ['a.io'] } },
} as unknown as FlowRunSources;
const step = (extra: Partial<FlowStep> = {}): FlowStep => ({ step: 1, nodeId: 'a', type: 'request', label: 'A', loops: [], out: 'success', ok: true, durationMs: 5, ...extra });
const result = (body: string) => ({ name: 'A', method: 'GET', url: 'u', status: 200, statusText: 'OK', responseTime: 1, body, testResults: [], error: null });

beforeEach(() => { resetFlowRuns(); vi.clearAllMocks(); });

describe('what the server gets', () => {
  it('only the collections of the flow, the environment of its Start block, and the protections of each collection', () => {
    const p = buildFlowPayload(flow, sources) as Record<string, any>;
    expect(p.collections.map((c: AppCollection) => c._id)).toEqual(['c1']);
    expect(p.environment).toEqual({ u: 'prod', key: 'k' });
    expect(p.collectionVariables).toEqual({ c1: { v: '1' } });
    expect(p.secretKeys.c1.sort()).toEqual(['key', 'pin']);
    expect(p.allowedDomains).toEqual({ c1: ['a.io'] });
    // no other environment leaves the page
    expect(JSON.stringify(p)).not.toContain('"dev"}]');
    expect(p.environments).toEqual([{ _id: 'dev' }, { _id: 'prod' }]);
  });
  it('"no check" is said, not left out: the server lets a collection it knows nothing of call no domain', () => {
    const p = buildFlowPayload(flow, { ...sources, settings: { checkDomains: false } } as unknown as FlowRunSources) as Record<string, any>;
    expect(JSON.parse(JSON.stringify(p.allowedDomains))).toEqual({ c1: null });
  });
});

describe('a run', () => {
  it('follows the events, keeps counts and the path, and writes to the console', async () => {
    api.runFlowStream.mockImplementation(async (_p: unknown, on: (e: string, d: unknown) => void) => {
      on('run-id', { runId: 'R' });
      on('step-start', step());
      expect(getFlowRun('k')!.nodes.get('a')!.state).toBe('running');
      on('step-end', step({ result: result('{}') }));
      on('step-end', step({ step: 2, ok: false, out: 'failure', result: { ...result(''), status: 500 } }));
      on('flow-end', { status: 'failed', message: 'no', durationMs: 9 });
    });
    const log = vi.fn();
    await startFlowRun('k', {}, log);
    const run = getFlowRun('k')!;
    expect([run.status, run.message, run.steps.length]).toEqual(['failed', 'no', 2]);
    expect(run.nodes.get('a')).toEqual({ state: 'failed', count: 2, ms: 5, status: 500 });
    expect([...run.taken]).toEqual(['success a', 'failure a']);
    expect(log).toHaveBeenCalledTimes(2);
    clearFlowRun('k');
    expect(getFlowRun('k')).toBeUndefined();
  });

  it('a refusal, and a connection that ends too early, are failures', async () => {
    api.runFlowStream.mockRejectedValueOnce(new Error('The flow cannot run'));
    await startFlowRun('k', {}, () => {});
    expect(getFlowRun('k')).toMatchObject({ status: 'failed', message: 'The flow cannot run' });
    api.runFlowStream.mockImplementationOnce(async (_p: unknown, on: (e: string, d: unknown) => void) => { on('run-id', { runId: 'R' }); on('step-start', step()); });
    await startFlowRun('k', {}, () => {});
    expect(getFlowRun('k')!.message).toMatch(/connection/);
    expect(getFlowRun('k')!.nodes.size).toBe(0); // nothing is left running
  });

  it('pause and stop; a second start is ignored; a server that does not answer is cut off', async () => {
    let on!: (e: string, d: unknown) => void;
    api.runFlowStream.mockImplementation((_p: unknown, cb: typeof on, signal: AbortSignal) => new Promise((_, reject) => { on = cb; signal.addEventListener('abort', () => reject(new Error('aborted'))); }));
    const done = startFlowRun('k', {}, () => {});
    await startFlowRun('k', {}, () => {});
    expect(api.runFlowStream).toHaveBeenCalledTimes(1);
    on('run-id', { runId: 'R' });
    await pauseFlowRun('k');
    expect(getFlowRun('k')!.status).toBe('paused');
    expect(isActive(getFlowRun('k'))).toBe(true);
    clearFlowRun('k');
    expect(getFlowRun('k')).toBeDefined();
    api.stopRun.mockRejectedValue(new Error('down'));
    await stopFlowRun('k');
    await done;
    expect(getFlowRun('k')!.status).toBe('stopped');
  });

  it('the oldest bodies are let go of first', () => {
    const steps = [1, 2, 3].map(i => step({ step: i, result: result('x'.repeat(10)) }));
    expect(trimBodies(steps, 30)).toBe(steps);
    // the requests sent by scripts count too, even when the step itself has no body
    const heavy = [1, 2].map(i => step({ step: i, result: { ...result(''), testChildRequests: [{ name: 'x', method: 'GET', result: result('x'.repeat(10)) }] } as never }));
    expect(trimBodies(heavy, 15).map(s => s.bodyDropped === true)).toEqual([true, false]);
    expect(trimBodies(steps, 15).map(s => s.bodyDropped === true)).toEqual([true, true, false]);
    expect(applyFlowEvent({ status: 'running' } as never, 'later', {})).toEqual({ status: 'running' });
    let run = { status: 'running', startedAt: 0, steps: [], nodes: new Map(), taken: new Set() } as never;
    for (const out of ['each', 'each', 'done']) run = applyFlowEvent(run, 'step-end', step({ type: 'loop', nodeId: 'l', out })) as never;
    expect((run as unknown as { nodes: Map<string, { count: number }> }).nodes.get('l')!.count).toBe(2);
  });
});

describe('paths of a JSON body', () => {
  it('nearest first, simple names only, lists only when asked', () => {
    const body = JSON.stringify({ id: 1, 'a b': 2, data: { items: [{ id: 2, tags: ['x'] }], none: [] } });
    expect(jsonPaths(body)).toEqual(['id', 'data', 'data.items', 'data.none', 'data.items[0]', 'data.items[0].id', 'data.items[0].tags', 'data.items[0].tags[0]']);
    expect(jsonPaths(body, true)).toEqual(['data.items', 'data.none', 'data.items[0].tags']);
    expect(jsonPaths('[{"id":1}]', true)).toEqual(['$']);
    expect(jsonPaths('[{"id":1}]')).toEqual(['$[0]', '$[0].id']);
    expect(jsonPaths('<a/>')).toEqual([]);
    expect(jsonPaths(undefined)).toEqual([]);
  });
});
