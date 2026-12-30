// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getFlowRun, resetFlowRuns, showPastRun, type FlowRun, type FlowStep } from './flowRun';
import { compactSteps, forgetRun, forgetRunsOf, getPastRuns, historyOn, keepRun, loadPastRuns, MAX_RUN_KEPT, MAX_TEXT_KEPT, readPastRun, resetPastRuns, RUNS_PER_FLOW } from './flowRunHistory';
import { deleteWorkspace } from './storageDriver';

const step = (extra: Partial<FlowStep> = {}): FlowStep => ({ step: 1, nodeId: 'a', type: 'request', label: 'A', path: [], out: 'success', ok: true, durationMs: 5, ...extra });
const result = (body: string, extra = {}) => ({ name: 'A', method: 'GET', url: 'u', status: 200, statusText: 'OK', responseTime: 1, body, testResults: [], error: null, ...extra }) as FlowStep['result'];
const run = (startedAt: number, extra: Partial<FlowRun> = {}): FlowRun => ({ status: 'passed', message: '', runId: 'r', startedAt, durationMs: 10, steps: [step({ result: result('{"id":1}') })], nodes: new Map(), taken: new Set(), ...extra });

const files = new Map<string, string>();
const desktop = () => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    getDataDir: async () => '/data',
    readJsonFile: async (f: string) => (files.has(f) ? JSON.parse(files.get(f)!) : null),
    writeJsonFile: async (f: string, d: unknown) => { files.set(f, JSON.stringify(d)); },
    deleteFile: async (f: string) => { files.delete(f); },
    deleteDirectory: async (d: string) => { for (const f of [...files.keys()]) if (f.startsWith(`${d}/`)) files.delete(f); },
  };
};
beforeEach(() => { files.clear(); localStorage.clear(); resetPastRuns(); resetFlowRuns(); });
afterEach(() => { delete (window as unknown as { electronAPI?: unknown }).electronAPI; vi.restoreAllMocks(); });

describe('past runs of the flows', () => {
  it('the desktop app keeps the last 20 runs of each flow, each in its file, and opens one again', async () => {
    desktop();
    await keepRun('w', 'other', run(1), []);
    for (let i = 1; i <= RUNS_PER_FLOW + 2; i++) await keepRun('w', 'f', run(100 + i), []);
    const own = getPastRuns('w')!.filter(r => r.flowId === 'f');
    expect([own.length, own[0].startedAt, getPastRuns('w')!.length]).toEqual([20, 122, 21]);
    expect([...files.keys()].filter(f => f.includes('/flow-run-')).length).toBe(21);
    resetPastRuns(); // the app is started again
    expect((await loadPastRuns('w')).length).toBe(21);
    const kept = (await readPastRun('w', own[0].id))!;
    expect(showPastRun('w f', own[0], kept)).toBe(true);
    const shown = getFlowRun('w f')!;
    expect([shown.past, shown.status, shown.steps[0].result!.body, shown.nodes.get('a')!.state, [...shown.taken]]).toEqual([own[0].id, 'passed', '{"id":1}', 'ok', ['success a']]);
    await keepRun('w', 'f', shown, []); // it is not a new run
    expect(getPastRuns('w')!.length).toBe(21);
    await forgetRun('w', own[0].id);
    expect(await readPastRun('w', own[0].id)).toBeNull();
    await forgetRunsOf('w', 'f');
    expect([getPastRuns('w')!.map(r => r.flowId), files.size]).toEqual([['other'], 2]);
  });

  it('a browser keeps the list only', async () => {
    await keepRun('w', 'f', run(1, { status: 'failed', message: 'no' }), []);
    expect(localStorage.length).toBe(1);
    expect(localStorage.getItem('apilix_flow_runs_w')).not.toContain('{\\"id');
    resetPastRuns();
    expect((await loadPastRuns('w'))[0]).toMatchObject({ status: 'failed', message: 'no', steps: 1 });
    expect(await readPastRun('w', getPastRuns('w')![0].id)).toBeNull();
  });

  it('nothing secret is written, in any form, nor the cookies and tokens of the headers', async () => {
    desktop();
    const secret = 'p@ss word/1"x';
    const full = step({
      message: `x ${secret}`, value: { name: 'v', text: secret }, returned: [{ name: 'v', text: secret }], rules: [{ name: secret, passed: false, error: secret }], notes: [secret],
      variables: [{ name: 'v', scope: 'flow', text: secret, was: secret, change: 'changed' }],
      result: result(`${'a'.repeat(MAX_TEXT_KEPT - 5)}${secret}`, { url: `h/${encodeURIComponent(secret)}`, resolvedUrl: `h/${encodeURI(secret)}`, statusText: secret, warnings: [secret], error: JSON.stringify({ secret }), requestHeaders: { authorization: 'Bearer zzz' }, requestBody: 'zzz', headers: { 'Set-Cookie': 'sid=zzz', 'x-api-key': 'zzz', 'x-other': secret }, testResults: [{ name: secret, passed: false, error: secret }] }),
    });
    const script = step({ type: 'script', result: result('', { scriptLogs: [{ level: 'log', args: [secret] }], testChildRequests: [{ name: secret, method: 'GET', result: { status: 0, error: secret, body: 'zzz', headers: {} } }] }) });
    await keepRun('w', 'f', run(1, { message: secret, steps: [full, script] }), [secret, '']);
    const written = [...files.values()].join('\n');
    expect(written).not.toMatch(/p@ss|p%40ss|word\/1|zzz/);
    expect((await readPastRun('w', getPastRuns('w')![0].id))!.steps[0]).toMatchObject({ bodyCut: true });
  });

  it('a long run lets go of its first steps, not of the last ones', () => {
    const big = Array.from({ length: 1000 }, (_, i) => step({ step: i, result: result('x'.repeat(MAX_TEXT_KEPT * 2), { headers: { a: 'b' } }), variables: [{ name: 'v', scope: 'flow', text: 'y'.repeat(500) }] }));
    const kept = compactSteps(big, []);
    expect(kept.length).toBe(1000);
    expect([kept[999].bodyCut, kept[999].result!.body!.length, kept[0].bodyDropped, kept[0].result!.body, kept[0].variablesCut]).toEqual([true, MAX_TEXT_KEPT, true, '', true]);
    expect(JSON.stringify(kept).length).toBeLessThan(MAX_RUN_KEPT * 1.3);
    expect(big[0].result!.body!.length).toBe(MAX_TEXT_KEPT * 2);
  });

  it('a run that ends after its flow, or its workspace, was deleted is not kept', async () => {
    desktop();
    const going = run(Date.now());
    await forgetRunsOf('w', 'f', true);
    await keepRun('w', 'f', going, []);
    expect(getPastRuns('w')).toEqual([]);
    await deleteWorkspace('gone');
    files.clear();
    await keepRun('gone', 'f', run(1), []);
    expect(files.size).toBe(0);
  });

  it('a file that was changed by hand is read with care, and a run going on is not replaced', async () => {
    desktop();
    files.set('/data/workspaces/w/flow-runs.json', JSON.stringify([null, 1, { id: '../../x', flowId: 'f', startedAt: 1, durationMs: 1, steps: 1, status: 'passed', message: '' }, { id: 'ok', flowId: 'f', startedAt: 1, durationMs: 1, steps: 1, status: 'passed', message: '' }]));
    files.set('/data/workspaces/w/flow-run-ok.json', JSON.stringify({ steps: [null, { step: 1 }, step()], failedStep: 'x' }));
    expect((await loadPastRuns('w')).map(r => r.id)).toEqual(['ok']);
    expect(await readPastRun('w', 'ok')).toEqual({ steps: [step()] });
    expect([historyOn(undefined), historyOn({}), historyOn({ flowRunHistory: false })]).toEqual([true, true, false]);
  });
});
