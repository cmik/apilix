// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { runCollectionInBrowser, stopWebRun } from './webRunner';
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
