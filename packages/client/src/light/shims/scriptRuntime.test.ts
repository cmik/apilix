import { afterEach, describe, expect, it, vi } from 'vitest';
import { runScriptInWorker, type ChildExecutor } from '../scriptRunner';
import { runScript, without } from './scriptRuntime';

vi.mock('../scriptRunner', () => ({ runScriptInWorker: vi.fn() }));
afterEach(() => { vi.mocked(runScriptInWorker).mockReset(); });
const context = { environment: { a: '1' }, collectionVariables: {}, globals: {}, dataRow: { r: '2' }, collVars: [], cookies: {} };

describe('Script block in the browser', () => {
  it('gives the Worker only what can be copied, and the responses when the script reads some', async () => {
    vi.mocked(runScriptInWorker).mockResolvedValue({ tests: [], consoleLogs: [] } as never);
    const deps = { context, executeRequestFn: vi.fn(), schemaCheck: () => null, over: () => null, writtenSink: { environment: new Set<string>(), collectionVariables: new Set<string>(), globals: new Set<string>() }, collectionItems: [{ name: 'x' }], secretKeys: ['k'], allowedDomains: [], flowResponses: [{ id: 'n' }], dbQueryFn: () => {} };
    const out = await runScript('apx.flow.set("a", 1)', null, {}, deps as never);
    const sent = vi.mocked(runScriptInWorker).mock.calls[0][3] as Record<string, unknown>;
    expect(structuredClone(sent)).toMatchObject({ secretKeys: ['k'], allowedDomains: [], flowResponses: [], context: { dataRow: { r: '2' } } });
    expect(sent.collectionItems).toBeUndefined();
    // cut short: the flow runner still finds what it reads
    expect([out.flow, out.removed]).toEqual([{ set: {}, removed: [] }, { environment: [], collectionVariables: [], globals: [] }]);
    await runScript('apx.flow.response("n"); apx.executeRequest("x")', null, {}, deps as never);
    expect(vi.mocked(runScriptInWorker).mock.calls[1][3]).toMatchObject({ flowResponses: [{ id: 'n' }], collectionItems: [{ name: 'x' }] });
  });

  it('sends the requests of the script from the page, and none once the flow is over', async () => {
    vi.mocked(runScriptInWorker).mockResolvedValue({ tests: [] } as never);
    const executeRequestFn = vi.fn(async (_item: unknown, _context: Record<string, unknown>) => ({ testResults: [] as unknown[] }));
    const writtenSink = { environment: new Set<string>(), collectionVariables: new Set<string>(), globals: new Set<string>() };
    let why: string | null = null;
    await runScript('x', null, {}, { context, executeRequestFn, writtenSink, schemaCheck: () => ({ name: 'Schema: 200' }), over: () => why });
    const child = vi.mocked(runScriptInWorker).mock.calls[0][4] as ChildExecutor;
    expect(await child({ name: 'c' }, { environment: { a: '3' } })).toEqual({ testResults: [{ name: 'Schema: 200' }] });
    expect(executeRequestFn.mock.calls[0][1]).toMatchObject({ environment: { a: '3' }, writtenSink });
    why = 'The flow ended';
    await expect(child({ name: 'c' }, {})).rejects.toThrow('The flow ended');
    expect(executeRequestFn).toHaveBeenCalledTimes(1);
  });

  it('a request that does not match its schema fails the script that launched it', async () => {
    vi.mocked(runScriptInWorker).mockImplementation(async (_c, _r, _v, _d, child) => { await child!({ name: 'Get user' }, {}); return { tests: [{ name: 'mine', passed: true }] } as never; });
    const run = (skipped: boolean) => runScript('x', null, {}, { context, executeRequestFn: async () => ({ testResults: [] }), schemaCheck: () => ({ name: 'Schema: 200', passed: false, skipped }) });
    expect((await run(false)).tests).toEqual([{ name: 'mine', passed: true }, { name: 'Schema: 200 (Get user)', passed: false, skipped: false }]);
    expect((await run(true)).tests).toHaveLength(1);
  });

  it('is cut short when the flow ends without it, or is stopped', async () => {
    vi.mocked(runScriptInWorker).mockImplementation((_c, _r, _v, _d, _child, _t, signal) => new Promise(resolve => { const end = () => resolve({ tests: [], error: signal!.reason } as never); if (signal!.aborted) end(); else signal!.addEventListener('abort', end); }));
    let why: string | null = null;
    const running = runScript('x', null, {}, { context, executeRequestFn: vi.fn(), over: () => why });
    why = 'The flow ended';
    expect(await running).toMatchObject({ error: 'The flow ended' });
    const cancel = new AbortController();
    const stopped = runScript('x', null, {}, { context, executeRequestFn: vi.fn(), signal: cancel.signal });
    cancel.abort();
    await stopped;
  });

  it('ends the requests the script did not wait for', async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(runScriptInWorker).mockImplementation(async (_c, _r, _v, _d, child) => { void child!({ name: 'slow' }, {}); return { tests: [] } as never; });
    await runScript('x', null, {}, { context, executeRequestFn: (_item, ctx) => { signal = ctx.signal as AbortSignal; return new Promise(() => {}); } });
    expect(signal!.aborted).toBe(true);
  });

  it('copies a scope without some names', () => { expect(without({ a: '1', b: '2' }, ['a', 'z'])).toEqual({ b: '2' }); });
});
