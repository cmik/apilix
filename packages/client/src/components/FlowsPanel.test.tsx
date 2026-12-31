// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useReducer, useState } from 'react';
import type { ApilixFlow, AppAction, AppState } from '../types';

const ctx = vi.hoisted(() => ({ current: null as unknown as { state: AppState; dispatch: (a: AppAction) => void } }));
vi.mock('../store', async (original) => ({ ...(await original<object>()), useApp: () => ctx.current }));
vi.mock('./Toast', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }) }));
const api = vi.hoisted(() => ({ runFlowStream: vi.fn(async (_payload: any, onEvent: (event: string, data: unknown) => void, _signal?: AbortSignal) => { onEvent('flow-end', { status: 'passed', message: '', durationMs: 1 }); }) }));
vi.mock('../api', async (original) => ({ ...(await original<object>()), ...api }));
import FlowsPanel from './FlowsPanel';
import { loadSchedulesFor, resetScheduleStore, setSchedules } from '../utils/scheduleStore';
import { showFlowsUsing } from '../utils/flowUse';
import { DEFAULT_AI_SETTINGS } from '../utils/aiDefaults';
import BlockSettings, { type BlockSettingsProps } from './flows/BlockSettings';
import FlowDocsDialog from './flows/FlowDocsDialog';

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.DOMMatrixReadOnly ??= class { m22 = 1; } as never;
});
let workspace = 0;
beforeEach(() => { workspace++; });
afterEach(cleanup);

const flowOf = (extra: Partial<ApilixFlow> = {}): ApilixFlow => ({ id: 'f', name: 'Checkout', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }], edges: [], ...extra });

const consoleLog = vi.fn();
const sent = vi.fn();
function App({ flows, more = {} }: { flows: ApilixFlow[]; more?: object }) {
  const [state, dispatch] = useReducer((s: ApilixFlow[], a: AppAction) => {
    if (a.type === 'FLOW_ADD') return [...s, a.payload];
    if (a.type === 'FLOW_UPDATE') return s.map(f => (f.id === a.payload.id ? { ...f, ...a.payload.patch } : f));
    if (a.type === 'FLOW_DELETE') return s.filter(f => f.id !== a.payload);
    return s;
  }, flows);
  ctx.current = { dispatch: a => (a.type === 'SCHEDULE_FLOW' ? sent(a) : a.type === 'ADD_CONSOLE_LOG' ? consoleLog(a.payload) : dispatch(a)), state: { activeWorkspaceId: `w${workspace}`, flows: state, collections: [], environments: [], activeEnvironmentId: null, globalVariables: {}, collectionVariables: {}, settings: {}, ai: { settings: DEFAULT_AI_SETTINGS }, ...more } as unknown as AppState };
  return <FlowsPanel />;
}

describe('the list of flows', () => {
  it('schedules a flow, or offers the schedules it has', () => {
    resetScheduleStore(); loadSchedulesFor(`w${workspace}`);
    render(<App flows={[flowOf(), flowOf({ id: 'bad', name: 'Broken', nodes: [...flowOf().nodes, { id: 'v', type: 'variable', x: 0, y: 0, data: {} }], edges: [{ id: 'e', from: 's', out: 'next', to: 'v' }] })]} />);
    sent.mockClear();
    expect(screen.getByLabelText('Schedule Broken')).toBeDisabled();
    expect(screen.getByLabelText('Schedule Broken')).toHaveAttribute('title', expect.stringContaining('Correct the flow first'));
    fireEvent.click(screen.getByLabelText('Schedule Checkout'));
    expect(sent).toHaveBeenLastCalledWith({ type: 'SCHEDULE_FLOW', payload: { flowId: 'f' } });
    sent.mockClear();
    act(() => setSchedules([{ id: 'x', name: 'Nightly', collectionId: '', flowId: 'f', every: '1h', enabled: true, webhooks: [], alertAfter: 1, onRecovery: true }]));
    expect(screen.getByLabelText('Schedule Checkout')).toHaveAttribute('title', 'Scheduled every 1h');
    fireEvent.click(screen.getByLabelText('Schedule Checkout'));
    expect(sent).not.toHaveBeenCalled();
    const box = within(screen.getByRole('dialog'));
    fireEvent.click(box.getByText('Nightly'));
    expect(sent).toHaveBeenLastCalledWith({ type: 'SCHEDULE_FLOW', payload: { flowId: 'f', scheduleId: 'x' } });
    fireEvent.click(box.getByRole('button', { name: 'New schedule' }));
    expect(sent).toHaveBeenLastCalledWith({ type: 'SCHEDULE_FLOW', payload: { flowId: 'f' } });
    resetScheduleStore();
  });

  it('renames, duplicates and deletes', () => {
    render(<App flows={[flowOf()]} />);
    fireEvent.click(screen.getByLabelText('Rename Checkout'));
    fireEvent.change(screen.getByLabelText('New name'), { target: { value: 'Order' } });
    fireEvent.keyDown(screen.getByLabelText('New name'), { key: 'Enter' });
    fireEvent.click(screen.getByLabelText('Duplicate Order'));
    expect(screen.getByText('Order copy')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Delete Order'));
    expect(screen.getByText('Order')).toBeInTheDocument(); // asked first
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.queryByText('Order')).toBeNull();
    expect(screen.getByText('Order copy')).toBeInTheDocument();
  });

  it('opens the editor: blocks are added and undone, a flow with a problem cannot be run', async () => {
    render(<App flows={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'New flow' }));
    const run = await screen.findByRole('button', { name: 'Run' }, { timeout: 5000 });
    expect(run).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Loop' }));
    expect(ctx.current.state.flows[0].nodes).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Variable' }));
    // linked to the block that was chosen
    await waitFor(() => expect(ctx.current.state.flows[0].edges.map(e => e.out)).toContain('each'));
    expect(run).toBeDisabled(); // the variable has no name
    expect(screen.getByRole('button', { name: /problem/ })).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Undo'));
    expect(ctx.current.state.flows[0].nodes).toHaveLength(2);
  });

  it('asks the inputs before a run, with what was typed the time before; a secret is not kept', async () => {
    localStorage.clear();
    const inputs = [{ name: 'user', value: 'ada' }, { name: 'password', value: '' }];
    render(<App flows={[flowOf({ nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: { inputs } }, { id: 'd', type: 'delay', x: 300, y: 0, data: { ms: 1 } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'd' }] })]} />);
    fireEvent.click(screen.getByText('Checkout'));
    const run = async () => { fireEvent.click(await screen.findByRole('button', { name: 'Run' }, { timeout: 5000 })); return within(screen.getByRole('dialog', { name: 'Run Checkout' })); };
    let dialog = await run();
    expect(api.runFlowStream).not.toHaveBeenCalled();
    expect(dialog.getByLabelText('user')).toHaveAttribute('placeholder', 'ada');
    expect(dialog.getByLabelText('password')).toHaveAttribute('type', 'password');
    fireEvent.keyDown(dialog.getByLabelText('user'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    dialog = await run();
    fireEvent.change(dialog.getByLabelText('user'), { target: { value: 'grace' } });
    fireEvent.change(dialog.getByLabelText('password'), { target: { value: 'hopper-1906' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Run' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    const sent = api.runFlowStream.mock.calls[0][0];
    expect(sent.flow.nodes[0].data.inputs).toEqual([{ name: 'user', value: 'grace' }, { name: 'password', value: 'hopper-1906' }]);
    expect(sent.hiddenKeys).toEqual(['password']);
    expect(ctx.current.state.flows[0].nodes[0].data.inputs).toEqual(inputs); // the Start block is as it was
    dialog = await run();
    expect(dialog.getByLabelText('user')).toHaveValue('grace');
    expect(dialog.getByLabelText('password')).toHaveValue('');
    fireEvent.click(dialog.getByRole('button', { name: 'Use the default values' }));
    expect(dialog.getByLabelText('user')).toHaveValue('');
    expect(JSON.stringify({ ...localStorage })).not.toContain('hopper');
  });

  it('a secret typed for a run does not show in the Console', async () => {
    api.runFlowStream.mockImplementationOnce(async (_p, on) => {
      on('step-end', { step: 1, nodeId: 'r', type: 'request', label: 'R', path: [], out: 'success', ok: true, durationMs: 1, result: { iteration: 1, name: 'R', method: 'GET', url: 'x', resolvedUrl: 'https://a.test/?p=p%40ss+one', status: 200, headers: {}, body: '{"p":"p@ss one"}', testResults: [] } });
      on('flow-end', { status: 'passed', message: '', durationMs: 1 });
    });
    render(<App flows={[flowOf({ nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: { inputs: [{ name: 'password', value: '' }] } }, { id: 'd', type: 'delay', x: 300, y: 0, data: { ms: 1 } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'd' }] })]} />);
    fireEvent.click(screen.getByText('Checkout'));
    fireEvent.click(await screen.findByRole('button', { name: 'Run' }, { timeout: 5000 }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('password'), { target: { value: 'p@ss one' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(consoleLog).toHaveBeenCalled());
    expect(JSON.stringify(consoleLog.mock.lastCall)).not.toMatch(/ss.one/);
  });

  it('an input proposes what its value can use: not the variables of a collection, which it does not see', async () => {
    const more = { globalVariables: { host: 'g' }, collections: [{ _id: 'c', info: { name: 'C' }, item: [{ id: 'r', name: 'R', request: { method: 'GET', url: { raw: 'x' } } }], variable: [{ key: 'home', value: 'c' }] }] };
    render(<App more={more} flows={[flowOf({ nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: { inputs: [{ name: 'user', value: '' }] } }, { id: 'r', type: 'request', x: 300, y: 0, data: { collectionId: 'c', requestId: 'r' } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'r' }] })]} />);
    fireEvent.click(screen.getByText('Checkout'));
    fireEvent.click(await screen.findByRole('button', { name: 'Run' }, { timeout: 5000 }));
    fireEvent.change(within(screen.getByRole('dialog')).getByLabelText('user'), { target: { value: '{{ho' } });
    const offered = [...document.querySelectorAll('[data-variable-suggestion]')].map(b => b.textContent);
    expect(offered.some(t => t!.includes('host'))).toBe(true);
    expect(offered.some(t => t!.includes('home'))).toBe(false);
  });

  it('a Wait until block: its rules read its own response, its limits are checked', () => {
    const onPatch = vi.fn();
    const node = { id: 'w', type: 'wait' as const, x: 0, y: 0, data: { collectionId: '', requestId: '', rules: [{ on: 'response', from: '', assertion: { type: 'status', op: 'class', value: '2xx' } }], interval: 2000, timeout: 60000 } };
    render(<BlockSettings ai={{ state: 'ready', onPreview: () => {} }} onBreakpoint={() => {}} onNote={() => {}} node={node} requestBlocks={[]} collections={[]} environments={[]} flows={[]} suggestions={[]} problems={[]} bodyOf={() => undefined} onPatch={onPatch} onLabel={vi.fn()} onOpenRequest={vi.fn()} onOpenFlow={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Choose…' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Response of')).toBeNull();
    fireEvent.change(screen.getByLabelText('For at most (seconds)'), { target: { value: '90' } });
    expect(onPatch).toHaveBeenLastCalledWith({ timeout: 90000 }, 'timeout');
    fireEvent.change(screen.getByLabelText('Send again every (milliseconds)'), { target: { value: '10' } });
    expect(onPatch).toHaveBeenCalledTimes(1);
  });

  it('documentation that changes elsewhere while it is open', () => {
    const save = vi.fn();
    const dialog = (text: string) => <FlowDocsDialog name="F" text={text} onSave={save} onExport={() => {}} onClose={() => {}} />;
    const { rerender } = render(dialog('first'));
    rerender(dialog('second'));
    expect(screen.getByText('second')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Write' }));
    fireEvent.change(screen.getByLabelText('Documentation'), { target: { value: 'mine' } });
    rerender(dialog('third'));
    expect(screen.getByLabelText('Documentation')).toHaveValue('mine');
    expect(screen.getByText(/changed elsewhere/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Take that text' }));
    expect(screen.getByLabelText('Documentation')).toHaveValue('third');
  });

  it('documentation: exported as a page or as Markdown', async () => {
    render(<App flows={[flowOf({ description: 'Pays', nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: { inputs: [{ name: 'password', value: 'hunter2hunter2' }] } }, { id: 'd', type: 'delay', x: 300, y: 0, data: { ms: 1 } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'd' }] })]} />);
    fireEvent.click(screen.getByText('Checkout'));
    fireEvent.click(await screen.findByRole('button', { name: 'Documentation' }, { timeout: 5000 }));
    fireEvent.click(screen.getByRole('button', { name: 'Export…' }));
    const page = await screen.findByTitle('Documentation preview', {}, { timeout: 5000 });
    expect(page.getAttribute('sandbox')).toBe('');
    expect(page.getAttribute('srcdoc')).toContain('Waits 0.001 s.');
    expect(page.getAttribute('srcdoc')).not.toContain('hunter2');
    fireEvent.click(screen.getByRole('button', { name: 'Markdown' }));
    expect(screen.getByText(/flowchart LR/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Include credentials'));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText(/hunter2hunter2/)).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a note that is not a text does not break the editor', async () => {
    render(<App flows={[flowOf({ nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {}, note: 5 as never }] })]} />);
    fireEvent.click(screen.getByText('Checkout'));
    expect(await screen.findByRole('button', { name: 'Run' }, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Note:/)).toBeNull();
  });

  it('documentation: of the flow, of an input, of a block', async () => {
    render(<App flows={[flowOf({ nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: { inputs: [{ name: 'user', value: '' }] } }, { id: 'd', type: 'delay', x: 300, y: 0, data: { ms: 1 } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'd' }] })]} />);
    fireEvent.click(screen.getByText('Checkout'));
    fireEvent.click(await screen.findByRole('button', { name: 'Documentation' }, { timeout: 5000 }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('Documentation'), { target: { value: '# Orders\n\nPays **one**.<img src=x onerror=alert(1)>' } });
    fireEvent.keyDown(dialog.getByLabelText('Documentation'), { key: 'Escape' }); // nothing is lost
    fireEvent.click(dialog.getByRole('tab', { name: 'Read' }));
    expect(dialog.getByRole('heading', { name: 'Orders' })).toBeInTheDocument();
    expect(document.querySelector('[onerror]')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.contextMenu(document.querySelector('[data-block="start"]')!);
    fireEvent.change(screen.getByLabelText('Input description'), { target: { value: 'Who signs in' } });
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Starts here' } });
    expect(screen.getByLabelText('Note: Starts here')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(within(screen.getByRole('dialog')).getByText('Who signs in')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Flows' }));
    expect(screen.getByText(/^Orders Pays one/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Checkout'));
    fireEvent.click(await screen.findByRole('button', { name: 'Documentation' }));
    expect(screen.getByRole('dialog')).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a flow deleted while it is paused does not leave its run waiting', async () => {
    let signal!: AbortSignal;
    api.runFlowStream.mockImplementationOnce((_p: any, on: any, s?: AbortSignal) => new Promise<void>((_, reject) => { signal = s!; signal.addEventListener('abort', () => reject(new Error('cut'))); on('paused', { nodeId: 'd', type: 'delay', label: 'Delay', path: [], reason: 'breakpoint' }); }));
    render(<App flows={[flowOf({ nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }, { id: 'd', type: 'delay', x: 300, y: 0, data: { ms: 1 } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'd' }] })]} />);
    fireEvent.click(screen.getByText('Checkout'));
    fireEvent.click(await screen.findByRole('button', { name: 'Run' }, { timeout: 5000 }));
    fireEvent.click(screen.getByRole('button', { name: 'Flows' }));
    fireEvent.click(screen.getByLabelText('Delete Checkout'));
    expect(screen.getByText(/Its run is stopped/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(signal.aborted).toBe(true));
  });

  it('a breakpoint: from the menu of a block or its settings, disabled, removed; a run gets those that are on', async () => {
    render(<App flows={[flowOf({ nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }, { id: 'd', type: 'delay', x: 300, y: 0, data: { ms: 1 } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'd' }] })]} />);
    fireEvent.click(screen.getByText('Checkout'));
    await screen.findByRole('button', { name: 'Run' }, { timeout: 5000 });
    const block = () => document.querySelector('[data-block="delay"]')!;
    const choose = (label: string) => { fireEvent.contextMenu(block()); fireEvent.click(within(screen.getByRole('menu')).getByText(label)); };
    fireEvent.contextMenu(block());
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByLabelText('Name of the flow'));
    expect(screen.queryByRole('menu')).toBeNull();
    choose('Add a breakpoint');
    expect(within(block() as HTMLElement).getByLabelText('Breakpoint')).toBeInTheDocument();
    expect(screen.getByLabelText('Pause before this block')).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(api.runFlowStream.mock.calls.at(-1)![0]).toMatchObject({ breakpoints: { f: ['d'] } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run' })).toBeInTheDocument());
    choose('Disable the breakpoint');
    expect(within(block() as HTMLElement).getByLabelText('Disabled breakpoint')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(api.runFlowStream.mock.calls.at(-1)![0]).toMatchObject({ breakpoints: {} });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run' })).toBeInTheDocument());
    choose('Remove the breakpoint');
    expect(screen.queryByLabelText(/reakpoint$/)).toBeNull();
    fireEvent.click(screen.getByLabelText('Pause before this block'));
    expect(within(block() as HTMLElement).getByLabelText('Breakpoint')).toBeInTheDocument();
  });

  it('on a phone: + adds after an output, an output then a block makes a link, and it can be undone', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    try {
      render(<App flows={[flowOf()]} />);
      fireEvent.click(screen.getByText('Checkout'));
      fireEvent.click(await screen.findByLabelText('Add after next of Start', undefined, { timeout: 5000 }));
      fireEvent.click(screen.getByRole('button', { name: 'Loop' }));
      const flow = () => ctx.current.state.flows[0];
      expect(flow().edges.map(e => e.out)).toEqual(['next']);
      expect(screen.getByLabelText('Block settings')).toBeInTheDocument();
      fireEvent.click(await screen.findByLabelText('Add after each item of Loop'));
      fireEvent.click(screen.getByRole('button', { name: 'Delay' }));
      // an output of the other block is as good as the block itself
      fireEvent.click(await screen.findByLabelText('Link next of Delay'));
      fireEvent.click(screen.getByLabelText('Link when done of Loop'));
      expect(flow().edges).toHaveLength(3);
      fireEvent.click(screen.getByLabelText('Link next of Delay'));
      fireEvent.click(screen.getByRole('button', { name: 'Unlink' }));
      expect(flow().edges).toHaveLength(2);
      fireEvent.click(screen.getByLabelText('Undo'));
      expect(flow().edges).toHaveLength(3);
      // the block a link starts from goes away: the next tap is not for that link, and it does not come back with the block
      fireEvent.click(screen.getByLabelText('Link next of Delay'));
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
      fireEvent.click(screen.getByLabelText('Delete'));
      expect(flow().nodes).toHaveLength(2);
      fireEvent.click(screen.getByLabelText('Undo'));
      expect(flow().nodes).toHaveLength(3);
      expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
      fireEvent.click(screen.getByLabelText('Link when done of Loop'));
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    } finally { vi.unstubAllGlobals(); }
  });

  it('shows the flows that use a request, asked from the collection tree', () => {
    const uses = flowOf({ id: 'g', name: 'Order', nodes: [{ id: 'a', type: 'request', x: 0, y: 0, data: { collectionId: 'c', requestId: 'r', name: 'Login' } }] });
    render(<App flows={[flowOf(), uses]} />);
    act(() => showFlowsUsing({ workspaceId: `w${workspace}`, collectionId: 'c', requestId: 'r', name: 'Login' }));
    expect(screen.queryByText('Checkout')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getByText('Checkout')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search flows'), { target: { value: 'login' } });
    expect(screen.queryByText('Checkout')).toBeNull();
    expect(screen.getByText('Order')).toBeInTheDocument();
    // with a flow open: its list first, then all of them; and nothing in another workspace
    fireEvent.click(screen.getByText('Order'));
    act(() => showFlowsUsing({ workspaceId: `w${workspace}`, collectionId: 'c', requestId: 'r', name: 'Login' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getByText('Checkout')).toBeInTheDocument();
    act(() => showFlowsUsing({ workspaceId: 'elsewhere', collectionId: 'c', requestId: 'r', name: 'Login' }));
    expect(screen.getByText('Checkout')).toBeInTheDocument();
    // a search left behind hides nothing: neither what is asked next, nor the last flow
    fireEvent.change(screen.getByLabelText('Search flows'), { target: { value: 'checkout' } });
    act(() => showFlowsUsing({ workspaceId: `w${workspace}`, collectionId: 'c', requestId: 'r', name: 'Login' }));
    expect(screen.getByText('Order')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    fireEvent.change(screen.getByLabelText('Search flows'), { target: { value: 'checkout' } });
    fireEvent.click(screen.getByLabelText('Delete Checkout'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByText('Order')).toBeInTheDocument();
  });

  it('opens an imported flow with broken entries', async () => {
    render(<App flows={[flowOf({ nodes: [null, { id: 'x', type: 'later' }, { id: 's', type: 'start' }] as never, edges: [null, { from: 'x' }] as never })]} />);
    fireEvent.click(screen.getByText('Checkout'));
    expect(await screen.findByRole('button', { name: 'Run' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Arrange' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delay' }));
    expect(ctx.current.state.flows[0].nodes.map(b => b.type)).toEqual(['later', 'start', 'delay']);
  });
});

describe('the settings of a block', () => {
  function Form({ type, data, ai = { state: 'ready', onPreview: () => {} } }: { type: 'condition' | 'delay' | 'loop' | 'ai'; data: Record<string, unknown>; ai?: BlockSettingsProps['ai'] }) {
    const [d, setD] = useState(data);
    seen = d;
    return <BlockSettings ai={ai} onBreakpoint={() => {}} onNote={() => {}} node={{ id: 'n', type, x: 0, y: 0, data: d }} requestBlocks={[]} collections={[]} environments={[]} flows={[]} onOpenFlow={() => {}} suggestions={[]} problems={[]} bodyOf={() => '{"data":{"items":[1]}}'} onPatch={p => setD(x => ({ ...x, ...p }))} onLabel={() => {}} onOpenRequest={() => {}} />;
  }
  let seen: Record<string, any> = {};

  it('a rule goes from a status to a variable and back', () => {
    render(<Form type="condition" data={{ match: 'all', rules: [{ on: 'response', from: '', assertion: { type: 'status', op: 'class', value: '2xx' } }] }} />);
    fireEvent.change(screen.getByLabelText('Comparison'), { target: { value: 'equals' } });
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: '201' } });
    expect(seen.rules[0].assertion).toEqual({ type: 'status', op: 'equals', value: '201' });
    fireEvent.change(screen.getByLabelText('Check'), { target: { value: 'variable' } });
    fireEvent.change(screen.getByLabelText('Variable name'), { target: { value: 'user' } });
    fireEvent.change(screen.getByLabelText('Comparison'), { target: { value: 'exists' } });
    expect(seen.rules[0]).toMatchObject({ on: 'variable', name: 'user', op: 'exists' });
    expect(screen.queryByLabelText('Value')).toBeNull();
    fireEvent.click(screen.getByLabelText('Remove rule'));
    expect(seen.rules).toEqual([]);
  });

  it('an AI block: its message, the fields of its answer, and the answer it keeps', () => {
    const data = { mode: 'live', prompt: '', name: 'answer', output: 'text' };
    const preview = vi.fn();
    const { rerender } = render(<Form type="ai" data={data} ai={{ state: 'off', onPreview: preview }} />);
    expect(screen.getByRole('note').textContent).toMatch(/not turned on/);
    expect(screen.getByRole('button', { name: /See what is sent/ })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Sort {{t}}' } });
    expect(screen.getByLabelText('Message').tagName).toBe('TEXTAREA');
    fireEvent.click(screen.getByRole('button', { name: /See what is sent/ }));
    expect(preview).toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText('Add a response to the message'));
    expect(screen.getByLabelText('Response of')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Form of the answer'), { target: { value: 'json' } });
    fireEvent.change(screen.getByLabelText('Field name'), { target: { value: 'kind' } });
    expect(screen.getByText('{{answer.kind}}')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Remove field'));
    expect(seen).toMatchObject({ prompt: 'Sort {{t}}', attach: true, output: 'json', fields: [] });
    rerender(<Form type="ai" data={data} ai={{ state: 'ready', answer: '{"kind":"bug"}', onPreview: preview }} />);
    expect(screen.queryByRole('note')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use the answer of the last run' }));
    expect(seen).toMatchObject({ mode: 'saved', saved: '{"kind":"bug"}' });
    expect(screen.queryByLabelText('Message')).toBeNull();
    // one the flow could not hold would keep it from running
    rerender(<Form type="ai" data={data} ai={{ state: 'ready', answer: 'x'.repeat(20001), onPreview: preview }} />);
    expect(screen.getByText(/too long to be saved/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use the answer of the last run' })).toBeNull();
  });

  it('an AI block that waits for a review can be read, not changed', () => {
    render(<Form type="ai" data={{ mode: 'live', prompt: 'x', name: 'a', apilixPendingImport: 'review' }} />);
    expect(screen.getByLabelText('Message')).toBeDisabled();
    expect(screen.getByText(/press Review/)).toBeInTheDocument();
  });

  it('an input has its name and its value on two lines, and can be removed', () => {
    const onPatch = vi.fn();
    const node = { id: 's', type: 'start' as const, x: 0, y: 0, data: { inputs: [{ name: 'id', value: '42' }, { name: 'url', value: 'https://example.com' }] } };
    render(<BlockSettings ai={{ state: 'ready', onPreview: () => {} }} onBreakpoint={() => {}} onNote={() => {}} node={node} requestBlocks={[]} collections={[]} environments={[]} flows={[]} suggestions={[]} problems={[]} bodyOf={() => undefined} onPatch={onPatch} onLabel={vi.fn()} onOpenRequest={vi.fn()} onOpenFlow={vi.fn()} />);
    const row = within(screen.getByRole('group', { name: 'Input 2' }));
    expect(row.getByText('Default value')).toBeInTheDocument();
    // side by side in this narrow panel, the name left no room for the value and the cross
    expect(row.getByLabelText('Remove input').parentElement).not.toContainElement(row.getByLabelText('Input value'));
    fireEvent.change(row.getByLabelText('Input value'), { target: { value: '{{base}}' } });
    expect(onPatch.mock.lastCall![0].inputs[1]).toEqual({ name: 'url', value: '{{base}}' });
    fireEvent.click(row.getByLabelText('Remove input'));
    expect(onPatch.mock.lastCall![0].inputs).toEqual([{ name: 'id', value: '42' }]);
  });

  it('a number is kept only when it is one in the limits', () => {
    render(<Form type="delay" data={{ ms: 1000 }} />);
    const field = screen.getByLabelText('Wait (milliseconds)');
    fireEvent.change(field, { target: { value: '' } });
    expect(seen.ms).toBe(1000);
    fireEvent.change(field, { target: { value: '99999999' } });
    expect(seen.ms).toBe(1000);
    fireEvent.change(field, { target: { value: '250' } });
    expect(seen.ms).toBe(250);
  });

  it('a loop offers the lists of the last response', () => {
    const { container } = render(<Form type="loop" data={{ mode: 'list', from: '', path: '' }} />);
    expect([...container.querySelectorAll('datalist option')].map(o => (o as HTMLOptionElement).value)).toEqual(['data.items']);
  });
});
