// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ApilixFlow, AppCollection } from '../types';

const api = vi.hoisted(() => ({ runFlowStream: vi.fn(), pauseRun: vi.fn(), resumeRun: vi.fn(), stopRun: vi.fn(), stepRun: vi.fn(), setRunBreakpoints: vi.fn(async () => {}) }));
vi.mock('../api', () => api);
import { applyFlowEvent, blockOf, branchOf, chooseRow, clearFlowRun, shownFlowRun, trimRows, getFlowRun, isActive, orderSteps, pauseFlowRun, resetFlowRuns, resumeFlowRun, startFlowRun, stepFlowRun, stopFlowRun, trimBodies, type FlowRun, type FlowStep } from './flowRun';
import { breakpointsOf, resetBreakpoints, setBreakpoint } from './breakpoints';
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
const step = (extra: Partial<FlowStep> = {}): FlowStep => ({ step: 1, nodeId: 'a', type: 'request', label: 'A', path: [], out: 'success', ok: true, durationMs: 5, ...extra });
const result = (body: string) => ({ name: 'A', method: 'GET', url: 'u', status: 200, statusText: 'OK', responseTime: 1, body, testResults: [], error: null });

beforeEach(() => { resetFlowRuns(); vi.clearAllMocks(); });

describe('the end of a run', () => {
  it('is told with this run, also when the user closed it or started another one before the connection was closed', async () => {
    const ended: FlowRun[] = [];
    let on: (e: string, d: unknown) => void = () => {};
    let close = () => {};
    api.runFlowStream.mockImplementation((_p: unknown, cb: typeof on) => new Promise<void>(resolve => { on = cb; close = resolve; }));
    const first = startFlowRun('k', {}, () => {}, { onEnd: r => ended.push(r) });
    on('step-end', step());
    on('flow-end', { status: 'passed', message: 'one', durationMs: 1 });
    const closeFirst = close;
    clearFlowRun('k');
    const second = startFlowRun('k', {}, () => {}, { onEnd: r => ended.push(r) });
    closeFirst();
    await first;
    expect([ended.map(r => r.message), getFlowRun('k')!.status]).toEqual([['one'], 'running']);
    on('flow-end', { status: 'failed', message: 'two', durationMs: 1 });
    clearFlowRun('k');
    close();
    await second;
    expect([ended.map(r => r.message), getFlowRun('k')]).toEqual([['one', 'two'], undefined]);
  });
});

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
  it('secrets are named to keep them out of the results, also when scripts may read them', () => {
    const p = buildFlowPayload(flow, { ...sources, settings: { protectScriptSecrets: false } } as unknown as FlowRunSources) as Record<string, any>;
    expect(p.secretKeys.c1).toEqual([]);
    expect(p.hiddenKeys.sort()).toEqual(['key', 'pin']);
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
    expect(run.nodes.get('a')).toEqual({ state: 'failed', active: 0, failed: true, count: 2, ms: 5, status: 500 });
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

  it('a data file: each row keeps its steps; the first that failed is shown once it is over', async () => {
    let on!: (e: string, d: unknown) => void;
    let end!: () => void;
    api.runFlowStream.mockImplementation((_p: unknown, cb: typeof on) => new Promise<void>(resolve => { on = cb; end = resolve; }));
    const done = startFlowRun('rows', {}, () => {}, { data: { file: 'u.csv', columns: ['user'], total: 3, source: [['ada'], ['bob'], ['eve']] } });
    const shown = () => shownFlowRun(getFlowRun('rows'))!;
    const row = (n: number, status: string, s: Partial<FlowStep>) => { on('row-start', { row: n }); on('step-end', step(s)); on('row-end', { row: n, status, message: status === 'failed' ? 'no' : '', durationMs: n }); };
    on('run-id', { runId: 'R' });
    row(1, 'passed', { result: result('one') as FlowStep['result'] });
    row(2, 'failed', { ok: false });
    on('row-start', { row: 3 });
    expect([shown().row, shown().steps.length, isActive(shown())]).toEqual([3, 0, true]);
    chooseRow('rows', 1);
    expect([shown().row, shown().steps[0].result!.body, shown().nodes.get('a')!.state, isActive(shown())]).toEqual([1, 'one', 'ok', false]);
    expect(shownFlowRun(getFlowRun('rows'))).toBe(shown()); // the same object, for useSyncExternalStore
    on('paused', { nodeId: 'a', type: 'request', label: 'A', path: [], reason: 'breakpoint' }); // what the user waits for
    expect([shown().row, shown().status]).toEqual([3, 'paused']);
    end(); // the server is gone
    await done;
    const run = getFlowRun('rows')!;
    expect(run.data!.rows.map(r => [r.row, r.status, r.values[0], r.count])).toEqual([[1, 'passed', 'ada', 1], [2, 'failed', 'bob', 1], [3, 'stopped', 'eve', 0]]);
    expect([run.status, shown().row, shown().message]).toEqual(['failed', 2, 'no']);
    const cut = applyFlowEvent({ ...run, status: 'running', data: { ...run.data!, rows: run.data!.rows.slice(0, 2) } }, 'error', { error: 'broken' });
    expect(cut.data!.rows.map(r => [r.row, r.status, r.message])).toEqual([[1, 'passed', ''], [2, 'failed', 'no'], [3, 'failed', 'broken']]);
    // too much is kept: first the rows that passed
    const kept = trimRows([...run.data!.rows, { ...run.data!.rows[0], row: 4, steps: [step()] }], 1100);
    expect(kept.map(r => [r.row, !!r.cut, r.count])).toEqual([[1, true, 1], [2, false, 1], [3, false, 0], [4, false, 1]]);
  });

  it('a second stop, not a double click, stops the cleanup too; the message says what it left', async () => {
    let on!: (e: string, d: unknown) => void;
    let end!: () => void;
    api.runFlowStream.mockImplementation((_p: unknown, cb: typeof on) => new Promise<void>(resolve => { on = cb; end = resolve; }));
    api.stopRun.mockReset().mockResolvedValue(undefined);
    const done = startFlowRun('clean', {}, () => {});
    on('run-id', { runId: 'R' });
    await stopFlowRun('clean');
    await stopFlowRun('clean');
    expect(api.stopRun).toHaveBeenCalledTimes(1);
    on('step-start', { ...step(), nodeId: 'k', type: 'cleanup' });
    expect(getFlowRun('clean')).toMatchObject({ status: 'running', cleaning: true });
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    await stopFlowRun('clean');
    now.mockRestore();
    expect(api.stopRun).toHaveBeenCalledTimes(2);
    on('flow-end', { status: 'failed', message: 'A failed', durationMs: 1, cleanup: { status: 'failed', message: 'The cleanup failed: B' } });
    expect(getFlowRun('clean')).toMatchObject({ status: 'failed', message: 'A failed. The cleanup failed: B', cleaning: undefined });
    end();
    await done;
  });

  it('breakpoints: the run is paused by the server; a click counts once; those changed meanwhile are sent', async () => {
    localStorage.clear();
    resetBreakpoints();
    let on!: (e: string, d: unknown) => void;
    let end!: () => void;
    api.runFlowStream.mockImplementation((_p: unknown, cb: typeof on) => new Promise<void>(resolve => { on = cb; end = resolve; }));
    setBreakpoint('w', 'f', 'a', true);
    const done = startFlowRun('k', {}, () => {}, { breakpoints: () => breakpointsOf('w', flow, [flow]) });
    expect(api.runFlowStream.mock.lastCall![0]).toEqual({ breakpoints: { f: ['a'] } });
    on('run-id', { runId: 'R' });
    expect(api.setRunBreakpoints).not.toHaveBeenCalled();
    setBreakpoint('w', 'f', 'a', false);
    setBreakpoint('w', 'other', 'a', true);
    expect(api.setRunBreakpoints.mock.calls).toEqual([['R', {}]]);
    const at = { nodeId: 'a', type: 'request', label: 'A', path: [], reason: 'breakpoint' };
    on('paused', at);
    expect(getFlowRun('k')).toMatchObject({ status: 'paused', at });
    // the next pause comes before the answer of the server
    api.stepRun.mockImplementationOnce(async () => { await Promise.resolve(); on('paused', { ...at, reason: 'step' }); await Promise.resolve(); });
    const step1 = stepFlowRun('k');
    expect(getFlowRun('k')).toMatchObject({ status: 'running', at: undefined });
    await stepFlowRun('k'); // a double click
    await step1;
    expect(api.stepRun).toHaveBeenCalledTimes(1);
    expect(getFlowRun('k')).toMatchObject({ status: 'paused', at: { reason: 'step' } });
    api.resumeRun.mockRejectedValueOnce(new Error('down'));
    await expect(resumeFlowRun('k')).rejects.toThrow('down');
    expect(getFlowRun('k')).toMatchObject({ status: 'paused', at: { reason: 'step' } });
    on('flow-end', { status: 'stopped', message: '', durationMs: 1 });
    expect(getFlowRun('k')!.at).toBeUndefined();
    end();
    await done;
    setBreakpoint('w', 'f', 'a', true);
    expect(api.setRunBreakpoints).toHaveBeenCalledTimes(1);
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

describe('things done at the same time', () => {
  const at = (n: number, nodeId: string, path: FlowStep['path'] = [], extra: Partial<FlowStep> = {}) => step({ step: n, nodeId, path, ...extra });
  it('steps are read branch by branch, under the block that started them', () => {
    const b = (branch: number) => ({ nodeId: 'p', branch, step: 2 });
    const t = (turn: number, s: number) => ({ nodeId: 'l', turn, of: 2, step: s });
    // as they end: the block that started the branches is the last
    const ended = [at(1, 's'), at(4, 'b', [b(2)]), at(3, 'a', [b(1)]), at(5, 'b2', [b(2)]), at(6, 'a2', [b(1)]), at(2, 'p'), at(8, 'l'), at(9, 'l'), at(11, 'y', [t(2, 9)]), at(10, 'x', [t(1, 8)]), at(12, 'x2', [t(1, 8)]), at(7, 'l'), at(13, 'e')];
    expect(orderSteps(ended).map(s => s.nodeId)).toEqual(['s', 'p', 'a', 'a2', 'b', 'b2', 'l', 'l', 'x', 'x2', 'l', 'y', 'e']);
    expect(branchOf(at(3, 'a', [b(1), { nodeId: 'l', turn: 1, of: 2 }, { nodeId: 'q', branch: 3 }]))).toBe('1.3');
    // turns one after the other keep the order of the run
    expect(orderSteps([at(1, 'l'), at(2, 'x', [{ nodeId: 'l', turn: 1, of: 2 }]), at(3, 'l')]).map(s => s.step)).toEqual([1, 2, 3]);
  });
  it('the steps of a flow it runs leave the canvas alone, even when its blocks have the same ids', () => {
    const inner = at(3, 'a', [{ nodeId: 'f', flow: 'Sign in', step: 2 }]);
    let run = { status: 'running', startedAt: 0, steps: [], nodes: new Map(), taken: new Set() } as never as FlowRun;
    run = applyFlowEvent(applyFlowEvent(run, 'step-start', inner), 'step-end', inner);
    expect([run.steps.length, run.nodes.size, run.taken.size]).toEqual([1, 0, 0]);
    expect([blockOf(inner), blockOf(at(4, 'a')), branchOf(at(5, 'x', [{ nodeId: 'p', branch: 2 }, { nodeId: 'f', flow: 'Sign in', step: 2 }]))]).toEqual(['f', 'a', '']);
  });
  it('a block run several times at once is running until the last one ends; the links of the branches are lit', () => {
    let run = { status: 'running', startedAt: 0, steps: [], nodes: new Map(), taken: new Set() } as never as FlowRun;
    run = applyFlowEvent(run, 'step-start', { nodeId: 'p', type: 'parallel', outs: ['b1', 'b2'] });
    expect([...run.taken]).toEqual(['b1 p', 'b2 p']);
    run = applyFlowEvent(applyFlowEvent(run, 'step-start', at(3, 'a')), 'step-start', at(4, 'a'));
    run = applyFlowEvent(run, 'step-end', at(3, 'a'));
    expect(run.nodes.get('a')!.state).toBe('running');
    run = applyFlowEvent(run, 'step-end', at(4, 'a'));
    expect(run.nodes.get('a')).toMatchObject({ state: 'ok', count: 2 });
    // a failure is not hidden by another run of the block that ends later, but by the next one
    run = applyFlowEvent(applyFlowEvent(run, 'step-start', at(5, 'a')), 'step-start', at(6, 'a'));
    run = applyFlowEvent(run, 'step-end', at(5, 'a', [], { ok: false, result: { status: 500 } as never }));
    run = applyFlowEvent(run, 'step-end', at(6, 'a', [], { result: { status: 200 } as never }));
    expect(run.nodes.get('a')).toMatchObject({ state: 'failed', status: 500 });
    expect(applyFlowEvent(applyFlowEvent(run, 'step-start', at(7, 'a')), 'step-end', at(7, 'a')).nodes.get('a')!.state).toBe('ok');
    expect(applyFlowEvent(run, 'flow-end', { status: 'failed', message: 'm', durationMs: 1, failedStep: 3 }).failedStep).toBe(3);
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
