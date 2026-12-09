// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { parseCollectionFile, appReducer } from '../store';
import { quarantineWorkspaceData, approveCollection, approveRoutes, enableInEditor, pendingScripts, pendingRouteScripts, quarantineItems } from './scriptQuarantine';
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
    expect(next.testScript).toBe('theirs()\nmine()');
    expect(next.preRequestScript).toBe('pre()');
    expect(enableInEditor({ ...open, bodyRaw: '{ half typed' }, open, true).bodyRaw).toBe('{ half typed');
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
