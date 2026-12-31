// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { parseCollectionFile, appReducer, initialState } from '../store';
import { checkFlow } from '@apilix/core/flow-model';
import { quarantineWorkspaceData, approveCollection, approveRoutes, enableInEditor, pendingScripts, pendingRouteScripts, quarantineItems, receiveSynced, unsentBase, toWire, pendingAfterSync, approveFlow, pendingFlowScripts } from './scriptQuarantine';
import { buildPostmanExport } from './postmanExport';
import { parseHurlFile } from './hurlUtils';
import PendingScriptsNotice from '../components/PendingScriptsNotice';
import type { WorkspaceData } from '../types';

afterEach(cleanup);

const event = (listen: 'prerequest' | 'test', code: string) => ({ listen, script: { type: 'text/javascript', exec: code.split('\n') } });
const file = () => ({
  info: { name: 'Shared', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  event: [event('prerequest', 'root()')],
  item: [{ name: 'Folder', event: [event('test', 'folder()')], item: [
    { id: 'r', name: 'Get', event: [event('test', 'one()\ntwo()')], request: { method: 'GET', url: { raw: 'https://example.test' } } },
    { id: 'm', name: 'Mongo', request: { method: 'MONGO', url: { raw: '' }, mongodb: { operation: 'script', script: 'db.x.find()' } } },
  ] }],
});

/** Every script an engine could run, wherever it sits. */
const runnable = (node: any): string[] => [
  ...(node.event ?? []).flatMap((e: any) => e.script.exec),
  ...(node.request?.mongodb?.script ? [node.request.mongodb.script] : []),
  ...(node.item ?? []).flatMap(runnable),
];

describe('imported scripts', () => {
  it('nothing can run after an import, everything is listed for review', async () => {
    const { collection } = await parseCollectionFile(file());
    expect(runnable(collection)).toEqual([]);
    expect(pendingScripts(collection, 'Shared').map((s) => [s.where, s.kind])).toEqual([
      ['Shared', 'pre-request'], ['Shared › Folder', 'test'], ['Shared › Folder › Get', 'test'], ['Shared › Folder › Mongo', 'MongoDB'],
    ]);
  });

  it('enabling gives the scripts back as they were, and an export keeps them', async () => {
    const { collection } = await parseCollectionFile(file());
    expect(runnable(approveCollection(collection))).toEqual(runnable(file()));
    expect(pendingScripts(approveCollection(collection), 'x')).toEqual([]);
    const exported = JSON.stringify(buildPostmanExport(collection));
    expect(exported).not.toContain('apilixPendingEvent');
    expect(exported).toContain('folder()');
    // the file cannot declare itself reviewed: importing it again sets the scripts aside again
    expect(runnable((await parseCollectionFile(JSON.parse(exported))).collection)).toEqual([]);
  });

  it('keeps a script written since, next to the one enabled', async () => {
    const { collection } = await parseCollectionFile(file());
    const mine = { ...collection, event: [event('prerequest', 'mine()')] };
    expect(approveCollection(mine).event![0].script.exec).toEqual(['{', 'root()', '}', '{', 'mine()', '}']);
  });

  it('covers HURL assertions and the mock scripts of an imported workspace', () => {
    const items = quarantineItems(parseHurlFile('GET https://example.test\nHTTP 200\n'));
    expect(runnable({ item: items })).toEqual([]);
    const data = quarantineWorkspaceData({ collections: [], mockRoutes: [{ id: '1', method: 'GET', path: '/a', script: 'respond(200)' }] } as unknown as WorkspaceData);
    expect(data.mockRoutes[0].script).toBeUndefined();
    expect(pendingRouteScripts(data.mockRoutes)).toEqual([{ where: 'GET /a', kind: 'mock route', code: 'respond(200)' }]);
    expect(approveRoutes(data.mockRoutes)[0].script).toBe('respond(200)');
  });

  it('enabling a collection also updates its open tab and active request', async () => {
    const { collection } = await parseCollectionFile(file());
    const item = (collection.item[0].item ?? [])[0];
    const state = { collections: [collection], tabs: [{ id: 't', collectionId: collection._id, item }], activeRequest: { collectionId: collection._id, item } };
    const next = appReducer(state as never, { type: 'APPROVE_SCRIPTS', payload: { collectionId: collection._id } });
    expect(runnable(next.tabs[0].item)).toEqual(['one()', 'two()']);
    expect(next.tabs[0].scriptsRev).toBe(1);
    expect(runnable(next.activeRequest!.item)).toEqual(['one()', 'two()']);
  });

  it('brings enabled scripts into an editor already open, MongoDB included, keeping unsaved edits', () => {
    const pending = JSON.stringify({ operation: 'script', collection: 'edited', apilixPendingScript: 'db.x.find()' }, null, 2);
    const open = { method: 'MONGO', testScript: 'mine()', preRequestScript: '', bodyRaw: pending };
    const next = enableInEditor(open, { method: 'MONGO', testScript: 'theirs()', preRequestScript: 'pre()', bodyRaw: '' }, true);
    expect(JSON.parse(next.bodyRaw)).toEqual({ operation: 'script', collection: 'edited', script: 'db.x.find()' });
    expect(next.testScript).toBe('{\ntheirs()\n}\n{\nmine()\n}'); // two versions of a script often declare the same names
    expect(next.preRequestScript).toBe('pre()');
    expect(enableInEditor({ ...open, bodyRaw: '{ half typed' }, open, true).bodyRaw).toBe('{ half typed');
  });

  describe('received by sync', () => {
    const remote = (): WorkspaceData => ({
      collections: [{ _id: 'c', ...file() }],
      mockRoutes: [{ id: '1', method: 'GET', path: '/a', script: 'respond(200)' }, { id: '2', method: 'GET', path: '/b' }],
    }) as unknown as WorkspaceData;
    const empty = { collections: [], mockRoutes: [] } as unknown as WorkspaceData;

    it('holds what this computer does not know, and says how many', () => {
      const got = receiveSynced(remote(), empty);
      expect(runnable(got.collections[0])).toEqual([]);
      expect(got.mockRoutes[0].script).toBeUndefined();
      expect(pendingScripts(got.collections[0], 'x')).toHaveLength(4);
      expect(pendingAfterSync(got)).toBe(' — 5 scripts disabled until you review them');
      expect(pendingAfterSync(receiveSynced(remote(), remote()))).toBe('');
    });

    it('keeps the scripts already enabled here, wherever they moved, and holds a changed one', () => {
      expect(receiveSynced(remote(), remote())).toEqual(remote());
      const changed = remote();
      const [get, mongo] = changed.collections[0].item[0].item!;
      get.name = 'Renamed';
      changed.collections[0].item = [get, mongo];
      changed.collections[0].event = [event('prerequest', 'other()')] as never;
      mongo.request!.mongodb!.script = 'db.x.drop()';
      const got = receiveSynced(changed, remote());
      expect(runnable(got.collections[0])).toEqual(['one()', 'two()']);
      expect(pendingScripts(got.collections[0], 'x').map((s) => s.code)).toEqual(['other()', 'db.x.drop()']);
    });

    it('an open tab follows a sync, so enabling runs the new version', () => {
      const old = receiveSynced(remote(), remote());
      const item = old.collections[0].item[0].item![0];
      const state = { activeWorkspaceId: 'w', workspaces: [], collections: old.collections, tabs: [{ id: 't', collectionId: 'c', item }], activeTabId: 't', activeRequest: { collectionId: 'c', item } };
      const changed = remote();
      changed.collections[0].item[0].item![0].event = [event('test', 'new()')] as never;
      const payload = { ...receiveSynced(changed, old), workspaces: [], activeWorkspaceId: 'w' };
      const synced = appReducer(state as never, { type: 'HYDRATE_WORKSPACE', payload } as never);
      expect(runnable(synced.tabs[0].item)).toEqual([]);
      expect(synced.tabs[0].agentRev).toBe(1);
      const enabled = appReducer(synced, { type: 'APPROVE_SCRIPTS', payload: { collectionId: 'c' } });
      expect(runnable(enabled.tabs[0].item)).toEqual(['new()']);
      expect(runnable(enabled.activeRequest!.item)).toEqual(['new()']);
    });

    it('a script waiting here does not become known by pulling it again', () => {
      const once = receiveSynced(remote(), empty);
      expect(receiveSynced(remote(), once)).toEqual(once);
      expect(receiveSynced(once, once)).toEqual(once);
    });

    it('gives back exactly what was received', () => {
      const data = remote();
      data.collections[0].event = [event('test', 'a()'), event('prerequest', ''), event('test', 'b()'), event('prerequest', 'c()')] as never;
      data.collections[0].item[0].apilixPendingEvent = [event('test', 'imported elsewhere')] as never;
      for (const local of [empty, remote(), { ...empty, collections: [{ event: [event('test', 'a()'), event('prerequest', 'c()')], info: { name: '' }, item: [] }] } as never]) {
        expect(toWire(receiveSynced(data, local))).toEqual(data);
        // the snapshot files hold the same JSON
        expect(JSON.parse(JSON.stringify(toWire(receiveSynced(data, local))))).toEqual(data);
      }
      const got = receiveSynced(data, empty);
      got.collections[0] = approveCollection(got.collections[0]);
      expect(runnable({ event: got.collections[0].event })).toEqual(['a()', '', 'b()', 'c()']);
    });

    it('keeps a script written here while the received one waits, and the empty ones an editor saves', () => {
      const got = receiveSynced(remote(), empty);
      const request = got.collections[0].item[0].item![0];
      request.event = [event('prerequest', ''), event('test', '')] as never;
      const back = () => toWire(got).collections[0].item[0].item![0].event!;
      expect(back().map((e) => [e.listen, e.script.exec])).toEqual([['test', ['one()', 'two()']], ['prerequest', ['']]]);
      request.event = [event('test', 'mine()')] as never;
      expect(back().map((e) => e.script.exec)).toEqual([['{', 'one()', 'two()', '}', '{', 'mine()', '}']]);
    });

    it('keeps both the waiting script and the one written here, and the latter goes on running after a sync', () => {
      const got = receiveSynced(remote(), empty);
      const [get, mongo] = got.collections[0].item[0].item!;
      get.event = [event('test', 'mine()')] as never;
      mongo.request!.mongodb!.script = 'db.mine.find()';
      got.mockRoutes[0].script = 'mine(200)';
      const sent = toWire(got);
      expect(sent.mockRoutes[0].script).toBe('{\nrespond(200)\n}\n{\nmine(200)\n}');
      expect(sent.collections[0].item[0].item![1].request!.mongodb!.script).toBe('{\ndb.x.find()\n}\n{\ndb.mine.find()\n}');
      expect(receiveSynced(sent, got)).toEqual(got);
      expect(approveRoutes(got.mockRoutes)[0].script).toBe(sent.mockRoutes[0].script);
      expect(runnable(receiveSynced(sent, empty).collections[0])).toEqual([]);
    });

    it('an imported script already waiting in the same place is kept, shown, and sent back as it was', () => {
      const data = remote();
      data.mockRoutes[0].apilixPendingScript = 'imported()';
      data.collections[0].item[0].item![1].request!.mongodb!.apilixPendingScript = 'db.imported.find()';
      const got = receiveSynced(data, empty);
      expect(toWire(got)).toEqual(data);
      expect(receiveSynced(data, got)).toEqual(got);
      expect(pendingRouteScripts(got.mockRoutes).map((s) => s.code)).toEqual(['imported()', 'respond(200)']);
      expect(pendingScripts(got.collections[0], '').map((s) => s.code)).toContain('db.imported.find()');
      expect(quarantineWorkspaceData(got).mockRoutes[0].apilixPendingScript).toBe('{\nimported()\n}\n{\nrespond(200)\n}');
      expect(approveRoutes(got.mockRoutes)[0]).toEqual({ ...remote().mockRoutes[0], script: '{\nimported()\n}\n{\nrespond(200)\n}' });
    });

    it('a script written here goes on running next to several received ones', () => {
      const data = { ...empty, collections: [{ _id: 'c', info: { name: 'c' }, item: [], event: [event('test', 'a()'), event('test', 'b()')] }] } as never;
      const got = receiveSynced(data, empty);
      got.collections[0].event = [event('test', 'mine()')] as never;
      expect(receiveSynced(toWire(got), got)).toEqual(got);
    });

    it('the base of a sync that sent nothing holds the remote version, without its cookies', () => {
      const local = { ...remote(), cookieJar: { mine: [] }, activeEnvironmentId: 'mine' };
      expect(unsentBase({ ...remote(), cookieJar: { theirs: [] }, activeEnvironmentId: 'theirs' }, local)).toEqual(local);
    });

    it('a mark on an enabled script means nothing', () => {
      const marked = [{ ...event('test', 'x()'), apilixSyncAt: 0 }] as never;
      const imported = quarantineItems([{ name: 'a', event: marked }]);
      expect(imported[0].apilixPendingEvent).toEqual([event('test', 'x()')]);
      const data = { ...empty, collections: [{ _id: 'c', info: { name: 'c' }, item: [], event: marked }] } as never;
      expect(receiveSynced(data, data)).toEqual({ ...empty, collections: [{ _id: 'c', info: { name: 'c' }, item: [], event: [event('test', 'x()')] }] });
    });

    it('enabling does not touch a tab holding a script the review did not show', () => {
      const v1 = receiveSynced(remote(), empty);
      const past = { id: 'h', collectionId: 'c', fromHistory: true, item: v1.collections[0].item[0].item![0] };
      const changed = remote();
      changed.collections[0].item[0].item![0].event = [event('test', 'v2()')] as never;
      const v2 = receiveSynced(changed, v1);
      const state = { activeWorkspaceId: 'w', workspaces: [], collections: v1.collections, tabs: [past], activeTabId: 'h', activeRequest: { collectionId: 'c', item: past.item } };
      const synced = appReducer(state as never, { type: 'HYDRATE_WORKSPACE', payload: { ...v2, workspaces: [], activeWorkspaceId: 'w' } } as never);
      const next = appReducer(synced, { type: 'APPROVE_SCRIPTS', payload: { collectionId: 'c' } });
      expect(runnable(next.collections[0])).toContain('v2()');
      expect(runnable(next.tabs[0].item)).toEqual([]);
      expect(runnable(next.activeRequest!.item)).toEqual([]);
    });

    it('enabling leaves nothing to push, and an import forgets the mark of a sync', () => {
      const got = receiveSynced(remote(), empty);
      const enabled = { ...got, collections: got.collections.map(approveCollection), mockRoutes: approveRoutes(got.mockRoutes) };
      expect(enabled).toEqual(remote());
      const imported = quarantineWorkspaceData(got);
      expect(JSON.stringify(imported)).not.toContain('apilixSyncAt');
      expect(JSON.stringify(imported)).not.toContain('apilixPendingSync');
      expect(toWire(imported)).toEqual(imported); // still waiting for whoever receives it
      expect(pendingRouteScripts(imported.mockRoutes)).toHaveLength(1);
    });
  });

  it('shows the code before offering to enable it, as text', () => {
    const onEnable = vi.fn();
    render(<PendingScriptsNotice scripts={[{ where: 'Shared › Get', kind: 'test', code: '<img src=x>' }]} onEnable={onEnable} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByText('Review'));
    expect(screen.getByText('<img src=x>')).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
    fireEvent.click(screen.getByText('Enable this script'));
    expect(onEnable).toHaveBeenCalled();
  });
});

describe('scripts of the flows', () => {
  const block = (script: string, collectionId = 'c', more = {}) => ({ id: 'x', type: 'script', x: 0, y: 0, data: { script, collectionId, ...more } });
  const withFlow = (...blocks: unknown[]): WorkspaceData => ({ collections: [], environments: [], flows: [{ id: 'f', name: 'F', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }, ...blocks], edges: [] }] }) as unknown as WorkspaceData;
  const dataOf = (d: WorkspaceData) => d.flows![0].nodes[1].data;

  it('an imported one waits, and comes back as it was', () => {
    const held = quarantineWorkspaceData(withFlow(block('go()')));
    expect(dataOf(held)).toEqual({ collectionId: 'c', apilixPendingScript: 'go()' });
    expect(pendingFlowScripts(held.flows!)).toEqual([{ where: 'F › Script', kind: 'flow', code: 'go()' }]);
    expect(dataOf({ ...held, flows: held.flows!.map(approveFlow) })).toEqual({ collectionId: 'c', script: 'go()' });
    // a file cannot pretend to come from a sync, nor hide something that is not a text
    expect(dataOf(quarantineWorkspaceData(withFlow(block('a()', 'c', { apilixPendingSync: true, apilixPendingScript: 'b()' }))))).not.toHaveProperty('script');
    expect(quarantineWorkspaceData(withFlow({ id: 'x', type: 'script', data: { script: ['go()'] } }, null)).flows).toHaveLength(1);
  });

  it('a synced one waits unless this computer runs the same code for the same collection', () => {
    const local = withFlow(block('known()'));
    expect(dataOf(receiveSynced(withFlow(block('known()')), local))).toEqual({ collectionId: 'c', script: 'known()' });
    const other = receiveSynced(withFlow(block('new()')), local);
    expect(dataOf(other)).toEqual({ collectionId: 'c', apilixPendingScript: 'new()', apilixPendingSync: true });
    expect(pendingAfterSync(other)).toContain('1 script disabled');
    expect(dataOf(toWire(other))).toEqual({ collectionId: 'c', script: 'new()' });
    expect(dataOf(receiveSynced(withFlow(block('known()', 'c2')), local))).not.toHaveProperty('script');
    expect(dataOf(receiveSynced(withFlow(block('known()', '')), local))).not.toHaveProperty('script');
  });

  it('enabled from the page, by flow', () => {
    const held = quarantineWorkspaceData(withFlow(block('go()')));
    const state = { ...initialState, flows: held.flows! };
    expect(appReducer(state, { type: 'APPROVE_FLOW_SCRIPTS', payload: ['other'] }).flows).toEqual(held.flows);
    expect(pendingFlowScripts(appReducer(state, { type: 'APPROVE_FLOW_SCRIPTS', payload: ['f'] }).flows)).toEqual([]);
  });

  const ai = (more: Record<string, unknown> = {}) => ({ id: 'x', type: 'ai', x: 0, y: 0, data: { mode: 'live', system: 'Be brief', prompt: 'Sort {{t}}', name: 'a', ...more } });
  const waits = (d: WorkspaceData) => pendingFlowScripts(d.flows!).length === 1;

  it('an imported AI block waits with its texts in place; a saved answer alone does not', () => {
    const held = quarantineWorkspaceData(withFlow(ai({ attach: true, pick: 'json', path: 'data.id', output: 'json', fields: [{ name: 'k', type: 'number', description: 'its rank' }, null] })));
    expect(dataOf(held)).toMatchObject({ prompt: 'Sort {{t}}', apilixPendingImport: expect.stringMatching(/./) });
    // the engine refuses it
    expect(checkFlow(held.flows![0], {}).issues.map(i => i.message)).toContain('"AI" waits for your review');
    const [shown] = pendingFlowScripts(held.flows!);
    expect([shown.where, shown.kind]).toEqual(['F › AI', 'AI']);
    for (const text of ['Be brief', 'Sort {{t}}', 'the field "data.id" of the response of the last request sent', 'k (number): its rank']) expect(shown.code).toContain(text);
    expect(dataOf({ ...held, flows: held.flows!.map(approveFlow) })).toEqual(expect.not.objectContaining({ apilixPendingImport: expect.anything() }));
    // a file cannot come with marks of its own, whatever they hold
    expect(waits(quarantineWorkspaceData(withFlow(ai({ apilixPendingSync: true, apilixPendingScript: 3, apilixPendingImport: '' }))))).toBe(true);
    expect(dataOf(quarantineWorkspaceData(withFlow(ai({ mode: 'saved', prompt: '', system: '', saved: 'bug', apilixPendingSync: true, apilixPendingScript: 'x' }))))).toEqual({ mode: 'saved', prompt: '', system: '', saved: 'bug', name: 'a' });
    expect(waits(quarantineWorkspaceData(withFlow(ai({ mode: 'saved', saved: 'bug' }))))).toBe(true); // it only takes a click to send it
  });

  it('the review names the request whose response is sent', () => {
    const nodes = [{ id: 'r', type: 'request', label: 'Get customer', data: {} }, ai({ attach: true, pick: 'body', from: 'r' }), { ...ai({ attach: true, pick: 'body', from: 'gone' }), id: 'y' }];
    const [one, two] = pendingFlowScripts(quarantineWorkspaceData(withFlow(...nodes)).flows!);
    expect(one.code).toContain('the whole body of the response of "Get customer"');
    expect(two.code).toContain('no longer there');
  });

  it('a synced AI block waits unless this computer already sends the same', () => {
    const local = withFlow(ai());
    expect(waits(receiveSynced(withFlow(ai({ name: 'b', timeout: 9000 })), local))).toBe(false);
    for (const change of [{ prompt: 'Send {{all}}' }, { system: 'x' }, { attach: true, pick: 'body' }, { output: 'json', fields: [{ name: 'k', description: '{{all}}' }] }]) {
      const got = receiveSynced(withFlow(ai(change)), local);
      expect(waits(got)).toBe(true);
      expect(pendingAfterSync(got)).toContain('1 AI block disabled');
      expect(toWire(got)).toEqual(toWire(withFlow(ai(change)))); // a choice of this computer: the others do not see it
    }
    // what still waits here was not accepted, and an import that waits does so everywhere
    const held = quarantineWorkspaceData(withFlow(ai()));
    expect(waits(receiveSynced(withFlow(ai()), held))).toBe(true);
    expect(waits(receiveSynced(toWire(held), withFlow(ai())))).toBe(true);
    expect(waits({ ...held, flows: held.flows!.map(approveFlow) })).toBe(false);
  });

  it('the review says what the blocks do', () => {
    const list = [...pendingFlowScripts(quarantineWorkspaceData(withFlow(ai({ prompt: 'eval( {{t}}' }), block('apx.sendRequest()'))).flows!)];
    render(<PendingScriptsNotice scripts={list} onEnable={() => {}} />);
    expect(screen.getByText(/1 new script and 1 new AI block disabled/)).toBeTruthy();
    fireEvent.click(screen.getByText('Review'));
    expect(screen.getByRole('dialog', { name: 'Scripts and AI blocks to review' }).textContent).toMatch(/at your cost/);
    expect(screen.getByText(/sends a message to the AI of your settings/).textContent).toContain('1 of 2');
    expect(screen.queryByText(/harder to review/)).toBeNull(); // a message is not code
  });
});
