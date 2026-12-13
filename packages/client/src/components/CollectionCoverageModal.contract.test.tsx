// @vitest-environment jsdom

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { AppCollection } from '../types';

const dispatch = vi.fn();
const toast = { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() };
const appState: Record<string, unknown> = {};
const checkConformance = vi.fn();

vi.mock('../store', () => ({ useApp: () => ({ state: appState, dispatch }) }));
vi.mock('./Toast', () => ({ useToast: () => toast }));
vi.mock('../api', () => ({ checkConformance: (...a: unknown[]) => checkConformance(...a) }));

import CollectionCoverageModal from './CollectionCoverageModal';

(globalThis as unknown as { __APP_VERSION__: string }).__APP_VERSION__ = 'test';

const v1 = `openapi: 3.0.3
info: { title: Shop, version: '1.0' }
paths:
  /users:
    get: { responses: { '200': { description: ok } } }
  /users/{id}:
    delete: { responses: { '204': { description: gone } } }
`;
const v2 = `openapi: 3.0.3
info: { title: Shop, version: '2.0' }
paths:
  /users:
    get: { responses: { '200': { description: ok } } }
  /orders:
    post: { responses: { '201': { description: created } } }
`;
const collection = {
  _id: 'c1',
  info: { name: 'Shop' },
  item: [
    { id: 'r1', name: 'List users', request: { method: 'GET', url: { raw: '/users' } } },
    { id: 'r2', name: 'Delete user', request: { method: 'DELETE', url: { raw: '/users/7' } } },
  ],
} as unknown as AppCollection;
const savedRun = {
  id: 'run1', name: 'Shop – 10:00', collectionId: 'c1', collectionName: 'Shop', timestamp: 1,
  iterations: [{ iteration: 1, dataRow: {}, results: [{ requestId: 'r1', name: 'List users', method: 'GET', url: '/users', status: 200, statusText: 'OK', responseTime: 1, testResults: [], error: null, body: '[1]', headers: { 'content-type': 'application/json' } }] }],
  config: {}, summary: {},
};

const specBox = () => screen.getByLabelText('Specification text');
/** Paste a specification and leave the field, as a user does. */
function load(text: string) {
  fireEvent.change(specBox(), { target: { value: text } });
  fireEvent.blur(specBox());
}
const openTab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));

beforeEach(() => {
  localStorage.clear();
  for (const k of Object.keys(appState)) delete appState[k];
  Object.assign(appState, { activeWorkspaceId: 'ws1', collections: [collection], recentRuns: [], savedRuns: [] });
  dispatch.mockClear(); checkConformance.mockReset();
  for (const f of Object.values(toast)) f.mockClear();
});
afterEach(() => cleanup());

describe('remembering the specification', () => {
  it('is restored the next time the window opens, and can be forgotten', () => {
    const first = render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    load(v1);
    expect(screen.getByText(/Remembered for this collection/)).toBeInTheDocument();
    first.unmount();

    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    expect(specBox()).toHaveValue(v1);
    expect(screen.getByText('2/2 operations covered')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Forget'));
    expect(screen.queryByText(/Remembered for this collection/)).not.toBeInTheDocument();
    cleanup();
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    expect(specBox()).toHaveValue('');
  });

  it('is per collection and not shared with another workspace', () => {
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    load(v1);
    cleanup();
    const other = { ...collection, _id: 'c2' } as AppCollection;
    render(<CollectionCoverageModal collection={other} onClose={() => {}} />);
    expect(specBox()).toHaveValue('');
    cleanup();
    appState.activeWorkspaceId = 'ws2';
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    expect(specBox()).toHaveValue('');
  });

  it('does not keep text that is not a specification, and leaves the specs of deleted collections out', () => {
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    load('{ nope');
    load('foo: bar');
    expect(localStorage.getItem('apilix_collection_specs_ws1')).toBeNull();
    load(v1);
    expect(localStorage.getItem('apilix_collection_specs_ws1')).toContain('c1');
    cleanup();
    appState.collections = []; // the collection was deleted
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    expect(localStorage.getItem('apilix_collection_specs_ws1')).toBeNull();
  });

  it('keeps a specification chosen as a file, with its name', async () => {
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    const file = { name: 'shop-v1.yaml', size: v1.length, text: async () => v1 };
    fireEvent.change(screen.getByLabelText('Specification file'), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByText(/Remembered for this collection \(shop-v1\.yaml\)/)).toBeInTheDocument());
  });
});

describe('Changes tab', () => {
  function twoVersions() {
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    load(v1);
    load(v2); // v1 becomes the previous version
    openTab('Changes');
  }

  it('compares the specification with the version it replaced and shows which requests a breaking change touches', () => {
    twoVersions();
    expect(screen.getByText(/Comparing/)).toBeInTheDocument();
    expect(screen.getByText('1', { selector: 'span.text-2xl' })).toBeInTheDocument();
    expect(screen.getByText(/the operation was removed/)).toBeInTheDocument();
    expect(screen.getByText('used by: Delete user')).toBeInTheDocument();
    expect(screen.getByText(/1 breaking change\(s\) touch your requests/)).toBeInTheDocument();
  });

  it('adds the request of an operation that is new', () => {
    twoVersions();
    fireEvent.click(screen.getByLabelText('Create the request for POST /orders'));
    expect(dispatch).toHaveBeenCalledTimes(1);
    const action = dispatch.mock.calls[0][0];
    expect(action.type).toBe('UPDATE_COLLECTION');
    expect(action.payload.item).toHaveLength(3);
    expect(action.payload.item[2].request.method).toBe('POST');
    expect(toast.success).toHaveBeenCalled();
  });

  it('copies the comparison as Markdown', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    twoVersions();
    fireEvent.click(screen.getByText('Copy as Markdown'));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(writeText.mock.calls[0][0]).toMatch(/^# Shop 1\.0 → Shop 2\.0/);
    expect(writeText.mock.calls[0][0]).toContain('used by: Delete user');
  });

  it('swaps the direction, and compares with an older version pasted here', () => {
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    load(v2);
    openTab('Changes');
    expect(screen.getByText(/Compare the loaded specification with an older version/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Older specification text'), { target: { value: v1 } });
    expect(screen.getByText('used by: Delete user')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Swap'));
    // now v2 -> v1: POST /orders is the operation that disappears, and none of the requests calls it
    expect(screen.queryByText('used by: Delete user')).not.toBeInTheDocument();
    expect(screen.getByText(/the operation was removed/)).toBeInTheDocument();
  });

  it('names the version that cannot be read', () => {
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    load(v2);
    openTab('Changes');
    fireEvent.change(screen.getByLabelText('Older specification text'), { target: { value: '{ nope' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/The older version/);
  });
});

describe('Conformance tab', () => {
  it('asks for a specification, then for a run', () => {
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    openTab('Conformance');
    expect(screen.getByText(/Load a specification above/)).toBeInTheDocument();
    load(v1);
    expect(screen.getByText(/has no run yet/)).toBeInTheDocument();
  });

  it('checks the last run on the server and lists what does not match, with a link to the request', async () => {
    appState.recentRuns = [savedRun];
    checkConformance.mockResolvedValue({
      entries: [], left: 0,
      violations: [{ requestId: 'r1', name: 'List users', method: 'GET', url: '/users', status: 200, path: '/users', valid: false, errors: [{ path: '/0', message: 'must be string' }] }],
      summary: { results: 2, checked: 2, conforming: 1, violating: 1, skipped: 3, skippedReasons: { 'empty body': 3 }, unresolvedReferences: 0 },
    });
    const onClose = vi.fn();
    render(<CollectionCoverageModal collection={collection} onClose={onClose} />);
    load(v1);
    openTab('Conformance');
    fireEvent.click(screen.getByText('Check the last run'));
    await screen.findByText('1/2');
    expect(checkConformance.mock.calls[0][0]).toMatchObject({ openapi: '3.0.3' });
    expect(checkConformance.mock.calls[0][1]).toEqual([expect.objectContaining({ requestId: 'r1', status: 200, body: '[1]' })]);
    expect(screen.getByText('must be string', { exact: false })).toBeInTheDocument();
    expect(screen.getByText('/0')).toBeInTheDocument();
    expect(screen.getByText(/Not checked \(3\)/)).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Open the request List users'));
    expect(dispatch).toHaveBeenCalledWith({ type: 'OPEN_TAB', payload: { collectionId: 'c1', item: collection.item[0] } });
    expect(onClose).toHaveBeenCalled();
  });

  it('says so when everything matches, and forgets the answer when the specification changes', async () => {
    appState.recentRuns = [savedRun];
    checkConformance.mockResolvedValue({ entries: [], violations: [], left: 0, summary: { results: 1, checked: 1, conforming: 1, violating: 0, skipped: 0, skippedReasons: {}, unresolvedReferences: 0 } });
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    load(v1);
    openTab('Conformance');
    fireEvent.click(screen.getByText('Check the last run'));
    await screen.findByText('Every checked response matches the specification.');
    fireEvent.change(specBox(), { target: { value: v2 } });
    expect(screen.queryByText('Every checked response matches the specification.')).not.toBeInTheDocument();
  });

  it('shows what the server said when the check fails', async () => {
    appState.recentRuns = [savedRun];
    checkConformance.mockRejectedValue({ response: { data: { error: 'spec must be an OpenAPI 3.x or Swagger 2.0 document' } } });
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    load(v1);
    openTab('Conformance');
    fireEvent.click(screen.getByText('Check the last run'));
    expect(await screen.findByRole('alert')).toHaveTextContent('spec must be an OpenAPI 3.x or Swagger 2.0 document');
  });

  it('drops an answer that arrives after the specification or the run changed', async () => {
    appState.recentRuns = [savedRun];
    let finish: (v: unknown) => void = () => {};
    checkConformance.mockImplementation(() => new Promise(r => { finish = r; }));
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    load(v1);
    openTab('Conformance');
    fireEvent.click(screen.getByText('Check the last run'));
    expect(screen.getByText('Checking…')).toBeInTheDocument();
    fireEvent.change(specBox(), { target: { value: v2 } }); // another specification while the server works
    finish({ entries: [], violations: [], summary: { results: 1, checked: 1, conforming: 1, violating: 0, skipped: 0, skippedReasons: {}, unresolvedReferences: 0 } });
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByText('Every checked response matches the specification.')).not.toBeInTheDocument();
    expect(screen.getByText('Check the last run')).toBeInTheDocument();
  });

  it('mentions the responses that were too large to send', async () => {
    const big = { ...savedRun, iterations: [{ iteration: 1, dataRow: {}, results: [{ ...savedRun.iterations[0].results[0], body: 'x'.repeat(1_000_001) }, savedRun.iterations[0].results[0]] }] };
    appState.recentRuns = [big];
    checkConformance.mockResolvedValue({ entries: [], violations: [], summary: { results: 1, checked: 1, conforming: 1, violating: 0, skipped: 0, skippedReasons: {}, unresolvedReferences: 0 } });
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    load(v1);
    openTab('Conformance');
    fireEvent.click(screen.getByText('Check the last run'));
    expect(await screen.findByText(/1 response\(s\) over 1 MB were not sent/)).toBeInTheDocument();
    expect(checkConformance.mock.calls[0][1]).toHaveLength(1);
  });

  it('mentions responses left out when the run is bigger than the server accepts', async () => {
    const many = { ...savedRun, iterations: [{ iteration: 1, dataRow: {}, results: Array.from({ length: 503 }, (_, i) => ({ ...savedRun.iterations[0].results[0], name: `n${i}` })) }] };
    appState.recentRuns = [many];
    checkConformance.mockResolvedValue({ entries: [], violations: [], summary: { results: 500, checked: 500, conforming: 500, violating: 0, skipped: 0, skippedReasons: {}, unresolvedReferences: 0 } });
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    load(v1);
    openTab('Conformance');
    fireEvent.click(screen.getByText('Check the last run'));
    expect(await screen.findByText(/3 more were left out/)).toBeInTheDocument();
  });
});
