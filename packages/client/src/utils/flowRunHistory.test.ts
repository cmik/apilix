// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyFlowEvent, clearFlowRun, getFlowRun, resetFlowRuns, showPastRun, shownFlowRun, startFlowRun, type FlowRun, type FlowStep } from './flowRun';
import { compactSteps, forgetLostRuns, forgetRun, forgetRunsOf, getPastRuns, historyOn, keepRun, loadPastRuns, MAX_RUN_KEPT, MAX_TEXT_KEPT, readPastRun, resetPastRuns, RUNS_KEPT, RUNS_PER_FLOW } from './flowRunHistory';
import { deleteWorkspace, writeWorkspace } from './storageDriver';

const step = (extra: Partial<FlowStep> = {}): FlowStep => ({ step: 1, nodeId: 'a', type: 'request', label: 'A', path: [], out: 'success', ok: true, durationMs: 5, ...extra });
const result = (body: string, extra = {}) => ({ name: 'A', method: 'GET', url: 'u', status: 200, statusText: 'OK', responseTime: 1, body, testResults: [], error: null, ...extra }) as FlowStep['result'];
const run = (startedAt: number, extra: Partial<FlowRun> = {}): FlowRun => ({ status: 'passed', message: '', runId: 'r', startedAt, durationMs: 10, steps: [step({ result: result('{"id":1}') })], nodes: new Map(), taken: new Set(), ...extra });

const files = new Map<string, string>();
const locked = new Set<string>();
const desktop = () => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    getDataDir: async () => '/data',
    readJsonFile: async (f: string) => { if (locked.has(f)) throw new Error('EBUSY'); return (files.has(f) ? JSON.parse(files.get(f)!) : null); },
    writeJsonFile: async (f: string, d: unknown) => { files.set(f, JSON.stringify(d)); },
    deleteFile: async (f: string) => { if (locked.has(f)) throw new Error('EBUSY'); files.delete(f); },
    listDir: async (d: string) => [...files.keys()].filter(f => f.startsWith(`${d}/`)).map(f => f.slice(d.length + 1)),
    deleteDirectory: async (d: string) => { for (const f of [...files.keys()]) if (f.startsWith(`${d}/`)) files.delete(f); },
  };
};
beforeEach(() => { files.clear(); locked.clear(); localStorage.clear(); resetPastRuns(); resetFlowRuns(); });
afterEach(() => { delete (window as unknown as { electronAPI?: unknown }).electronAPI; vi.restoreAllMocks(); });

describe('past runs of the flows', () => {
  it('what was sent to the AI is cut and masked like the rest', async () => {
    const [kept] = await compactSteps([step({ type: 'ai', ai: { model: 'm', calls: 1, inputTokens: 2, outputTokens: 3, sent: { system: '', prompt: `k3y-value ${'x'.repeat(MAX_TEXT_KEPT * 2)}` } } })], ['k3y-value']);
    expect(kept.ai).toMatchObject({ model: 'm', calls: 1 });
    expect(kept.ai!.sent!.prompt).not.toContain('k3y-value');
    expect(kept.ai!.sent!.prompt.length).toBeLessThanOrEqual(MAX_TEXT_KEPT);
  });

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

  it('a run with a data file is one entry, with its rows; the secret columns are not written', async () => {
    desktop();
    const row = (n: number, status: 'passed' | 'failed', values: string[]) => ({ row: n, status, message: status === 'failed' ? `no ${values[1]}` : '', durationMs: n, steps: [step({ result: result(`sent ${values[1]} by ${values[0]}`) })], count: 1, nodes: new Map(), taken: new Set<string>(), values });
    const rows = [row(1, 'passed', ['ada', 'hunter22']), row(2, 'failed', ['bob', 'swordfish'])];
    await keepRun('w', 'f', run(1, { status: 'failed', message: '1 of 2', steps: [], data: { file: 'u.csv', columns: ['user', 'password'], total: 2, rows, source: rows.map(r => r.values) } }), []);
    expect([...files.values()].join()).not.toMatch(/hunter22|swordfish/);
    const past = getPastRuns('w')![0];
    expect([past.rows, past.steps]).toEqual([{ total: 2, failed: 1 }, 2]);
    expect(showPastRun('w f', past, (await readPastRun('w', past.id))!)).toBe(true);
    const shown = shownFlowRun(getFlowRun('w f'))!;
    expect([shown.row, shown.message, shown.steps[0].result!.body]).toEqual([2, 'no ••••••••', 'sent •••••••• by bob']);
    expect(getFlowRun('w f')!.data!.rows.map(r => [r.row, ...r.values])).toEqual([[1, 'ada', '••••••••'], [2, 'bob', '••••••••']]);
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

  it('a long run lets go of its first steps, not of the last ones', async () => {
    const big = Array.from({ length: 1000 }, (_, i) => step({ step: i, result: result('x'.repeat(MAX_TEXT_KEPT * 2), { headers: { a: 'b' } }), variables: [{ name: 'v', scope: 'flow', text: 'y'.repeat(500) }] }));
    const kept = await compactSteps(big, []);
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

  const list = '/data/workspaces/w/flow-runs.json';
  const runFiles = () => [...files.keys()].filter(f => f.includes('/flow-run-'));

  it('values received during the run and tokens in addresses are not written', async () => {
    desktop();
    let live = run(1, { steps: [step({ result: result('{"token":"brand-new-token"}', { size: 27, url: 'https://a.test/cb?access_token=qqq1', resolvedUrl: 'https://a.test/cb#access_token=qqq2', headers: { Location: 'https://a.test/cb#access_token=qqq3', 'content-type': 'application/json; charset=utf-8', date: 'Wed, 30 Dec 2026 07:00:00 GMT' } }) })] });
    live = { ...applyFlowEvent({ ...live, status: 'running' }, 'secrets', { values: ['brand-new-token'] }), status: 'passed' };
    await keepRun('w', 'f', live, []);
    expect([...files.values()].join()).not.toMatch(/brand-new|qqq/);
    const kept = (await readPastRun('w', getPastRuns('w')![0].id))!.steps[0].result!;
    expect([kept.size, kept.headers!['content-type'], kept.headers!.date]).toEqual([27, 'application/json; charset=utf-8', 'Wed, 30 Dec 2026 07:00:00 GMT']);
  });

  it('the blocks and the links are shown as they were at the end, and the list keeps the status of the last run', async () => {
    desktop();
    const nodes = new Map([['p', { state: 'ok' as const, count: 1, ms: 1 }], ['a', { state: 'failed' as const, count: 2, ms: 5, status: 500 }]]);
    await keepRun('w', 'f', run(1, { status: 'failed', nodes, taken: new Set(['b1 p', 'b2 p']) }), []);
    const past = getPastRuns('w')![0];
    showPastRun('w f', past, (await readPastRun('w', past.id))!);
    const shown = getFlowRun('w f')!;
    expect([[...shown.taken], shown.nodes.get('a')!.state, shown.live]).toEqual([['b1 p', 'b2 p'], 'failed', undefined]);
  });

  it('a secret in base64, or at the place where a text is cut, is not written; ids and addresses stay right', async () => {
    const secret = 'test-S3cret';
    const [kept] = await compactSteps([step({ nodeId: `n-${secret}`, result: result(`{"h":"Basic ${btoa(`user:${secret}`)}","n":"ordinary-words-here"}`, { requestId: `${secret}-login`, url: 'http://localhost:3000/users/ada@example.com' }) })], [secret]);
    expect(kept.result!.body).toBe('{"h":"Basic ••••••••","n":"ordinary-words-here"}');
    expect([kept.nodeId, kept.result!.requestId, kept.result!.url]).toEqual([`n-${secret}`, `${secret}-login`, 'http://localhost:3000/users/ada@example.com']);
    for (let at = MAX_TEXT_KEPT - 40; at < MAX_TEXT_KEPT + 40; at++) {
      const [cut] = await compactSteps([step({ result: result(`${secret} ${'é'.repeat(at - 12)}${secret}${'é'.repeat(200)}`) })], [secret]);
      expect(cut.result!.body).not.toMatch(/tes|S3/);
      expect(cut.bodyCut).toBe(true);
    }
  });

  it('a secret is found in HTML, in a JSON that escapes more, in an address, and in base64 that follows a path', async () => {
    const secret = `p@ss&<w'o"r/d1`;
    const html = secret.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/'/g, '&#39;').replace(/"/g, '&quot;');
    const go = JSON.stringify(secret).replace(/&/g, '\\u0026').replace(/</g, '\\u003c');
    const php = JSON.stringify(secret).replace(/\//g, '\\/');
    const b64 = btoa(`user:${secret}`);
    for (const body of [`<input value="${html}">`, go, php, `/x/${b64}`, `id_${b64}`, `a-b/${b64}?x`]) {
      const [kept] = await compactSteps([step({ result: result(body, { url: `http://localhost:8080/login/ada:${secret}/x`, headers: { 'x-user': `ada:${secret}` } }) })], [secret]);
      expect(kept.result!.body, body).toContain('•');
      expect(JSON.stringify(kept), body).not.toMatch(/p@ss|r\/d1|r\\\\\/d1|&lt;w|u003cw|dXNlcj/);
      expect(JSON.stringify([kept.result!.url, kept.result!.headers])).not.toContain('ss&');
    }
  });

  it('a secret with an accent, as PHP and Python write it', async () => {
    const [kept] = await compactSteps([step({ result: result('{"k":"cl\\u00e9-secr\\u00e8te"}') })], ['clé-secrète']);
    expect(kept.result!.body).toBe('{"k":"••••••••"}');
  });

  it('a request without a name is kept, and a run whose tests quote whole responses stays within bounds', async () => {
    const test = { name: 'eql', passed: false, error: 'expected '.padEnd(30_000, 'y') };
    const turn = (i: number) => step({ step: i, message: 'm'.repeat(5000), result: result('z'.repeat(30_000), { name: undefined, testResults: [test, test] }) });
    const kept = await compactSteps(Array.from({ length: 1000 }, (_, i) => turn(i)), []);
    expect([kept.length, kept[999].result!.testResults.length, kept[0].result!.testResults[0].error!.length]).toEqual([1000, 2, 200]);
    expect(JSON.stringify(kept).length).toBeLessThan(MAX_RUN_KEPT * 1.5);
  });

  it('a huge log does not take the place of the other steps', async () => {
    const kept = await compactSteps([step({ result: result('small', { headers: { a: 'b' } }) }), step({ type: 'script', result: result('', { scriptLogs: [{ level: 'log', args: ['x'.repeat(2_100_000)] }] }) })], []);
    expect([kept[0].result!.body, kept[0].result!.headers, kept[0].bodyDropped]).toEqual(['small', { a: 'b' }, undefined]);
    expect((kept[1].result!.scriptLogs![0].args[0] as string).length).toBe(MAX_TEXT_KEPT);
  });

  it('a flow that seldom runs keeps its runs when others run often', async () => {
    await keepRun('w', 'monthly', run(1), []);
    for (let f = 0; f < 21; f++) for (let i = 0; i < RUNS_PER_FLOW; i++) await keepRun('w', `f${f}`, run(1000 + f * 100 + i), []);
    const all = getPastRuns('w')!;
    expect([all.length, all.filter(r => r.flowId === 'monthly').length]).toEqual([RUNS_KEPT, 1]);
  });

  it('closing a past run shows the last one again', () => {
    const past = { id: 'p', startedAt: 1, durationMs: 1, message: '', status: 'failed' as const };
    showPastRun('w g', past, { steps: [step()] });
    clearFlowRun('w g');
    expect(getFlowRun('w g')).toBeUndefined();
    let live: FlowRun | undefined;
    return startFlowRun('w g', {}, () => {}, { onEnd: r => { live = r; } }).then(() => {
      showPastRun('w g', past, { steps: [step()] });
      showPastRun('w g', { ...past, id: 'q' }, { steps: [] });
      expect(getFlowRun('w g')!.live).toBe(live);
      clearFlowRun('w g');
      expect(getFlowRun('w g')).toBe(live);
      clearFlowRun('w g');
      expect(getFlowRun('w g')).toBeUndefined();
    });
  });

  it('a list that cannot be read is not replaced; a damaged one starts again and its files go', async () => {
    desktop();
    await keepRun('w', 'f', run(1), []);
    const before = files.get(list);
    locked.add(list);
    await expect(keepRun('w', 'f', run(2), [])).rejects.toThrow();
    await expect(loadPastRuns('w')).rejects.toThrow();
    expect(files.get(list)).toBe(before);
    locked.clear();
    files.set(list, '[{');
    await keepRun('w', 'f', run(3), []);
    expect(runFiles().length).toBe(2);
    await forgetLostRuns('w', new Set(['f']));
    expect([runFiles().length, getPastRuns('w')!.map(r => r.startedAt)]).toEqual([1, [3]]);
  });

  it('the runs of a flow deleted elsewhere go; a file that cannot be deleted keeps its run in the list', async () => {
    desktop();
    await keepRun('w', 'gone', run(1), []);
    await keepRun('w', 'f', run(2), []);
    await forgetLostRuns('w', new Set(['f']));
    expect([getPastRuns('w')!.map(r => r.flowId), runFiles().length]).toEqual([['f'], 1]);
    locked.add(runFiles()[0]);
    await expect(forgetRunsOf('w', 'f')).rejects.toThrow();
    expect(getPastRuns('w')!.length).toBe(1);
    locked.clear();
    await forgetRunsOf('w', 'f');
    expect([getPastRuns('w'), runFiles()]).toEqual([[], []]);
  });

  it('a workspace that is brought back keeps its runs again', async () => {
    desktop();
    await keepRun('back', 'f', run(1), []);
    await deleteWorkspace('back');
    await writeWorkspace('back', { collections: [], environments: [], flows: [] } as never);
    await keepRun('back', 'f', run(2), []);
    expect([getPastRuns('back')!.map(r => r.startedAt), runFiles().length]).toEqual([[2], 1]);
  });

  it('two tabs of a browser do not erase the runs of each other', async () => {
    await keepRun('w', 'f', run(1), []);
    const other = [{ ...getPastRuns('w')![0], id: 'other', startedAt: 2 }, ...getPastRuns('w')!];
    localStorage.setItem('apilix_flow_runs_w', JSON.stringify(other));
    window.dispatchEvent(new StorageEvent('storage', { key: 'apilix_flow_runs_w' }));
    await vi.waitFor(() => expect(getPastRuns('w')!.length).toBe(2));
    localStorage.setItem('apilix_flow_runs_w', JSON.stringify([{ ...other[0], id: 'third', startedAt: 3 }, ...other]));
    await keepRun('w', 'f', run(4), []);
    expect(getPastRuns('w')!.map(r => r.startedAt)).toEqual([4, 3, 2, 1]);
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
