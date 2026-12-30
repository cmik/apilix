// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { runCollectionInBrowser, runFlowInBrowser, stopWebRun } from './webRunner';
import type { RunPayload, RunStreamCallbacks } from '../api';

// In these tests the runner's own `require('./request-engine')` is the real (Node) engine: a plain `require` is not
// reached by the bundler aliases that swap it for the browser engine in the real build. So the requests go to a real
// local server here; the browser engine under the runner is covered in shims/requestEngine.test.ts and in a browser.
let seen: string[] = [];
let server: http.Server;
let base = '';
beforeAll(async () => {
  server = http.createServer((req, res) => { seen.push(req.url || ''); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });
beforeEach(() => { seen = []; });

const item = (id: string, name: string, path: string, assertions?: unknown[]) => ({
  id, name, request: { method: 'GET', url: { raw: `${base}${path}` } }, ...(assertions ? { apilix: { assertions } } : {}),
});
const payload = (items: unknown[], extra: Partial<RunPayload> = {}): RunPayload => ({
  collection: { info: { name: 'c' }, item: items } as never, environment: {}, collectionVariables: {}, globals: {}, ...extra,
});

function record() {
  const events: string[] = [];
  const results: Array<{ name: string; iteration: number; status: number; testResults: Array<{ passed: boolean | null }> }> = [];
  const callbacks: RunStreamCallbacks = {
    onRunId: () => events.push('run-id'),
    onIterationStart: d => events.push(`iteration-start ${d.iteration} ${JSON.stringify(d.dataRow)}`),
    onResult: d => { events.push(`result ${d.iteration} ${d.name}`); results.push(d as never); },
    onIterationEnd: d => events.push(`iteration-end ${d.iteration}`),
    onStopped: () => events.push('stopped'),
    onDone: () => events.push('done'),
    onError: e => events.push(`error ${e}`),
  };
  return { events, results, callbacks };
}

describe('a flow in the browser', () => {
  const flow = (nodes: Array<[string, string, object]>, links: Array<[string, string, string]>) => ({
    collections: [{ _id: 'c', info: { name: 'C' }, item: [item('a', 'A', '/a'), item('b', 'B', '/b')] }],
    flow: { id: 'f', name: 'F', version: 1, nodes: [['s', 'start', {}], ...nodes].map(([id, type, data]) => ({ id, type, x: 0, y: 0, data })), edges: links.map(([from, out, to]) => ({ id: `${from}${to}`, from, out, to })) },
  });
  const sends = (id: string): [string, string, object] => [id, 'request', { collectionId: 'c', requestId: id, name: id }];

  it('sends the events of the server, together', async () => {
    const events: string[] = [];
    let batches = 0;
    let last = 0;
    await runFlowInBrowser(flow([sends('a'), sends('b')], [['s', 'next', 'a'], ['a', 'success', 'b']]), (event, data) => { events.push(`${event} ${(data as { nodeId?: string }).nodeId ?? ''}`.trim()); const now = performance.now(); if (now - last > 4) batches++; last = now; });
    expect(events).toEqual(['run-id', 'step-start s', 'step-end s', 'step-start a', 'step-end a', 'step-start b', 'step-end b', 'flow-end']);
    expect(batches).toBeLessThan(events.length);
    expect(seen).toEqual(['/a', '/b']);
  });

  it('lets the page breathe between blocks that send nothing', async () => {
    const turns = flow([['l', 'loop', { mode: 'count', count: '400', max: 400 }], ['v', 'variable', { name: 'x', mode: 'value', value: 'y' }]], [['s', 'next', 'l'], ['l', 'each', 'v']]);
    let clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 3)); // as if each block took a while
    const channels = vi.spyOn(globalThis, 'MessageChannel');
    let status = '';
    await runFlowInBrowser(turns, (event, data) => { if (event === 'flow-end') status = (data as { status: string }).status; });
    const pauses = channels.mock.calls.length;
    now.mockRestore(); channels.mockRestore();
    expect(status).toBe('passed');
    expect(pauses).toBeGreaterThan(50);
  });

  it('refuses one that cannot run, and stops by its id or its signal', async () => {
    await expect(runFlowInBrowser(flow([sends('gone')], [['s', 'next', 'gone']]), () => {})).rejects.toThrow(/cannot run/);
    const wait = flow([['d', 'delay', { ms: 5000 }], sends('a')], [['s', 'next', 'd'], ['d', 'next', 'a']]);
    const statusOf = async (act: (runId: string, cancel: AbortController) => void) => {
      let status = '';
      const cancel = new AbortController();
      await runFlowInBrowser(wait, (event, data) => { const d = data as { runId: string; status: string }; if (event === 'run-id') act(d.runId, cancel); if (event === 'flow-end') status = d.status; }, cancel.signal);
      return status;
    };
    expect(await statusOf(runId => stopWebRun(runId))).toBe('stopped');
    expect(await statusOf((_id, cancel) => cancel.abort())).toBe('stopped');
    expect(seen).toEqual([]);
  });
});

describe('the cleanup of a flow in the browser', () => {
  const nodes = [['s', 'start', {}], ['a', 'delay', { ms: 5000 }], ['k', 'cleanup', {}], ['b', 'delay', { ms: 200 }], ['c', 'delay', { ms: 0 }]].map(([id, type, data]) => ({ id, type, x: 0, y: 0, data }));
  const links = [['s', 'a'], ['k', 'b'], ['b', 'c']].map(([from, to]) => ({ id: from, from, out: 'next', to }));
  const run = async (stopAt: string[]) => {
    let id = '';
    const done: string[] = [];
    let end: { status: string; cleanup?: { status: string } } | undefined;
    await runFlowInBrowser({ collections: [], flow: { id: 'f', name: 'F', version: 1, nodes, edges: links } }, (event, data) => {
      const d = data as { runId: string; nodeId: string };
      if (event === 'run-id') id = d.runId;
      if (event === 'step-start' && stopAt.includes(d.nodeId)) stopWebRun(id);
      if (event === 'step-end') done.push(d.nodeId);
      if (event === 'flow-end') end = data as typeof end;
    });
    return [end!.status, end!.cleanup?.status, done.join('')];
  };

  // the request being sent is ended by its signal: see a real browser, the engine here is the one of Node
  it('a stop leads to the cleanup; a second one ends that too', async () => {
    expect(await run(['a'])).toEqual(['stopped', 'passed', 'sakbc']);
    expect(await run(['a', 'b'])).toEqual(['stopped', 'stopped', 'sakb']);
  });
});

describe('a flow with a data file in the browser', () => {
  it('runs once per row, with the events of the server', async () => {
    const events: string[] = [];
    const flow = { id: 'f', name: 'F', version: 1, nodes: [['s', 'start', {}], ['v', 'variable', { name: 'x', value: '{{col}}!' }]].map(([id, type, data]) => ({ id, type, x: 0, y: 0, data })), edges: [{ id: '1', from: 's', out: 'next', to: 'v' }] };
    await runFlowInBrowser({ collections: [], flow, data: { columns: ['col'], rows: [['a'], ['b']] } }, (event, data) => { const d = data as { row?: number; nodeId?: string; value?: { text: string }; message?: string }; if (event !== 'step-start') events.push([event, d.row, d.value?.text, event === 'flow-end' ? d.message : undefined].filter(Boolean).join(' ')); });
    expect(events).toEqual(['run-id', 'data-start', 'row-start 1', 'step-end', 'step-end a!', 'row-end 1', 'row-start 2', 'step-end', 'step-end b!', 'row-end 2', 'flow-end 2 of 2 rows passed']);
    await expect(runFlowInBrowser({ collections: [], flow, data: { columns: [], rows: [] } }, () => {})).rejects.toThrow(/no column/);
  });
});

describe('Runner in the browser', () => {
  it('runs every request for every row of a CSV file, with the row in the variables and the same events as the server', async () => {
    const { events, results, callbacks } = record();
    const file = new File(['id,name\n1,ada\n2,bob\n'], 'rows.csv', { type: 'text/csv' });
    await runCollectionInBrowser(payload([item('a', 'First', '/users/{{id}}', [{ type: 'status', op: 'equals', value: 200 }]), item('b', 'Second', '/n/{{name}}')]), file, callbacks);
    expect(seen).toEqual(['/users/1', '/n/ada', '/users/2', '/n/bob']);
    expect(events).toEqual([
      'run-id',
      'iteration-start 1 {"id":"1","name":"ada"}', 'result 1 First', 'result 1 Second', 'iteration-end 1',
      'iteration-start 2 {"id":"2","name":"bob"}', 'result 2 First', 'result 2 Second', 'iteration-end 2',
      'done',
    ]);
    expect(results[0].testResults[0].passed).toBe(true);
  });

  it('reads a JSON data file, and repeats without a file when iterations are asked', async () => {
    await runCollectionInBrowser(payload([item('a', 'One', '/{{v}}')]), new File(['[{"v":"x"},{"v":"y"}]'], 'rows.json'), record().callbacks);
    expect(seen).toEqual(['/x', '/y']);
    seen = [];
    await runCollectionInBrowser(payload([item('a', 'One', '/p')], { iterations: 3 }), undefined, record().callbacks);
    expect(seen).toHaveLength(3);
  });

  it('stops when asked, between two requests', async () => {
    const rec = record();
    let runId = '';
    const callbacks: RunStreamCallbacks = { ...rec.callbacks, onRunId: id => { runId = id; }, onResult: d => { rec.results.push(d as never); stopWebRun(runId); } };
    await runCollectionInBrowser(payload([item('a', 'One', '/1'), item('b', 'Two', '/2'), item('c', 'Three', '/3')]), undefined, callbacks);
    expect(rec.results.map(r => r.name)).toEqual(['One']);
    expect(rec.events).toContain('stopped');
  });

  it('a request that cannot be sent is a result with its error, the run goes on', async () => {
    const { events, results, callbacks } = record();
    const dead = { id: 'd', name: 'Dead', request: { method: 'GET', url: { raw: 'http://127.0.0.1:1/x' } } };
    await runCollectionInBrowser(payload([dead, item('b', 'Two', '/2')]), undefined, callbacks);
    expect(results.map(r => r.status)).toEqual([0, 200]);
    expect(events.at(-1)).toBe('done');
  });

  it('a database data source is refused with a clear message, and a collection without request is done at once', async () => {
    await expect(runCollectionInBrowser({ ...payload([]), dataSource: {} } as never, undefined, record().callbacks)).rejects.toThrow(/not available in the web version/);
    const { events, callbacks } = record();
    await runCollectionInBrowser(payload([]), undefined, callbacks);
    expect(events).toEqual(['done']);
  });

  it('refuses a malformed payload with the same messages as the server', async () => {
    const run = (extra: Record<string, unknown>) => runCollectionInBrowser(payload([item('1', 'One', '/a')], extra as never), undefined, record().callbacks);
    await expect(run({ schemaMode: 'loud' })).rejects.toThrow(/schemaMode must be/);
    await expect(run({ schemas: {} })).rejects.toThrow(/schemas must be an array/);
    await expect(run({ links: [] })).rejects.toThrow(/links must be an object/);
    await expect(run({ allCollectionItems: 'x' })).rejects.toThrow(/allCollectionItems must be an array/);
    expect(seen).toEqual([]);
  });

  it('an error during the run reaches the Runner as an error event, not as a rejection', async () => {
    const { events, callbacks } = record();
    const failing = { ...callbacks, onIterationStart: () => { throw new Error('boom'); } };
    await expect(runCollectionInBrowser(payload([item('1', 'One', '/a')]), undefined, failing)).resolves.toBeUndefined();
    expect(events.some(e => e.startsWith('error '))).toBe(true);
  });
});
