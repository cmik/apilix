// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { ApilixFlow, AppState } from '../../types';

const dispatch = vi.fn();
const flow = { id: 'f', name: 'Checkout', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: { inputs: [{ name: 'password', value: 'hunter-22' }] } }, { id: 'a', type: 'request', x: 0, y: 0, data: { collectionId: 'c', requestId: 'r', name: 'List' } }], edges: [] } as unknown as ApilixFlow;
const state = { flows: [flow], collections: [{ _id: 'c', info: { name: 'Shop', schema: '' }, item: [{ id: 'r', name: 'List', request: { method: 'GET', url: 'https://a.test', header: [] } }] }], environments: [], databases: [], responseSchemas: [], globalVariables: {}, globalVariableMeta: {}, collectionVariables: {} } as unknown as AppState;
vi.mock('../../store', async (original) => ({ ...(await original<object>()), useApp: () => ({ state, dispatch }) }));
vi.mock('../Toast', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }) }));
const save = vi.hoisted(() => vi.fn(async (_name: string, _content: string) => ({ ok: true, canceled: false })));
vi.mock('../../utils/responseFileSave', () => ({ saveResponseToFile: save }));
import FlowExportDialog from './FlowExportDialog';
import FlowImportDialog from './FlowImportDialog';

afterEach(() => { cleanup(); vi.clearAllMocks(); });
const choose = (text: string) => fireEvent.change(screen.getByTestId('flow-file'), { target: { files: [new File([text], 'a.flow.json')] } });

describe('the windows of a flow file', () => {
  it('exports with the requests and without the credentials, then imports it', async () => {
    const closed = vi.fn();
    render(<FlowExportDialog flow={flow} onClose={closed} />);
    expect(screen.getByText(/1 request, 1 value masked/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Save…'));
    await waitFor(() => expect(closed).toHaveBeenCalled());
    const [name, content] = save.mock.calls[0];
    expect(name).toBe('Checkout.flow.json');
    expect(content).not.toContain('hunter-22');
    cleanup();

    const done = vi.fn();
    render(<FlowImportDialog onDone={done} onClose={() => {}} />);
    expect(screen.getByText('Import')).toBeDisabled();
    choose(content);
    expect(await screen.findByText('Checkout 2')).toBeInTheDocument();
    expect(screen.getByText(/Uses the requests of your collection "Shop"/)).toBeInTheDocument();
    expect(screen.getByText(/1 value masked by the export/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/Add the requests of the file/));
    expect(screen.getByText(/Adds the collection "Shop"/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Import'));
    expect(dispatch.mock.calls.map(([a]) => a.type)).toEqual(['ADD_COLLECTION', 'FLOW_ADD']);
    expect(done).toHaveBeenCalledWith(dispatch.mock.calls[1][0].payload.id);
  });

  it('warns when the credentials are in the file', () => {
    render(<FlowExportDialog flow={flow} onClose={() => {}} />);
    fireEvent.click(screen.getByLabelText(/Include credentials/));
    expect(screen.getByRole('alert')).toHaveTextContent('Anyone with this file');
    fireEvent.click(screen.getByLabelText(/Include the requests/));
    expect(screen.getByText(/Nothing is masked/)).toBeInTheDocument();
  });

  it('exports to n8n, and says what remains to be done', async () => {
    render(<FlowExportDialog flow={{ ...flow, nodes: [...flow.nodes, { id: 'x', type: 'script', x: 0, y: 0, data: { collectionId: '', script: 'go()' } }], edges: [{ id: '1', from: 's', out: 'next', to: 'a' }, { id: '2', from: 'a', out: 'success', to: 'x' }] } as unknown as ApilixFlow} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'n8n' } });
    expect(screen.queryByLabelText(/Include the requests/)).toBeNull();
    expect(screen.getByTestId('n8n-notes')).toHaveTextContent(/To do in n8n.*Script: Write its script again/);
    fireEvent.click(screen.getByText('Save…'));
    await waitFor(() => expect(save).toHaveBeenCalled());
    const [name, content] = save.mock.calls[0];
    expect(name).toBe('Checkout.n8n.json');
    expect(content).not.toContain('hunter-22');
    expect(JSON.parse(content).nodes.map((n: { name: string }) => n.name)).toContain('List');
  });

  it('says why a file cannot be imported', async () => {
    render(<FlowImportDialog onDone={() => {}} onClose={() => {}} />);
    choose('nope');
    expect(await screen.findByRole('alert')).toHaveTextContent('This file is not JSON');
    expect(screen.getByText('Import')).toBeDisabled();
  });
});
