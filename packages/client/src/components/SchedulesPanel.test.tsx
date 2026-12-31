// @vitest-environment jsdom

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, within, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const state = {
  ai: { settings: { enabled: false, features: {} } },
  runToSchedule: null as unknown,
  flowToSchedule: null as unknown,
  activeWorkspaceId: 'w1',
  activeEnvironmentId: 'e1' as string | null,
  collections: [{ _id: 'c1', info: { name: 'Shop' }, item: [{ id: 'a', name: 'A', request: { method: 'GET', url: { raw: 'http://x' } } }], apilix: { presets: [{ id: 'p1', name: 'Smoke', requestIds: ['a'] }] } }],
  environments: [{ _id: 'e1', name: 'Prod', values: [] }],
  globalVariables: {}, collectionVariables: {}, databases: [], responseSchemas: [], schemaRunMode: 'warn',
  flows: [{ id: 'f1', name: 'Checkout', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: { inputs: [{ name: 'user', value: 'ada' }] } }, { id: 'n', type: 'request', x: 0, y: 0, data: { collectionId: 'c1', requestId: 'a', name: 'A' } }], edges: [] }],
};
const dispatch = vi.hoisted(() => vi.fn());
vi.mock('../store', () => ({ useApp: () => ({ state, dispatch }), generateId: () => 'abc123' }));
const toast = { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() };
vi.mock('./Toast', () => ({ useToast: () => toast }));
const runScheduleNow = vi.fn();
const saveFile = vi.fn();
vi.mock('../utils/responseFileSave', () => ({ saveResponseToFile: (...a: unknown[]) => saveFile(...a) }));
vi.mock('../api', () => ({ runScheduleNow: (id: string) => runScheduleNow(id) }));

import SchedulesPanel from './SchedulesPanel';
import { loadSchedulesFor, resetScheduleStore, getScheduleSnapshot, setServerState, setSchedules } from '../utils/scheduleStore';

const stored = () => JSON.parse(localStorage.getItem('apilix_schedules_w1') ?? '[]');

const initialCollections = JSON.parse(JSON.stringify(state.collections));
beforeEach(() => {
  // a store that applies UPDATE_COLLECTION, so what the panel changes in the collection can be read back
  state.collections = JSON.parse(JSON.stringify(initialCollections));
  state.runToSchedule = null;
  state.flowToSchedule = null;
  dispatch.mockReset();
  dispatch.mockImplementation((a: { type: string; payload: typeof state.collections[number] }) => {
    if (a.type === 'UPDATE_COLLECTION') state.collections = state.collections.map(c => (c._id === a.payload._id ? a.payload : c));
  });
  localStorage.clear(); resetScheduleStore(); loadSchedulesFor('w1'); runScheduleNow.mockReset(); saveFile.mockReset(); Object.values(toast).forEach(f => f.mockReset()); });
afterEach(() => cleanup());

function fillValid() {
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Shop health' } });
  fireEvent.change(screen.getByLabelText('Collection'), { target: { value: 'c1' } });
}

describe('SchedulesPanel', () => {
  it('says that scripts of a scheduled collection wait, and does not send them to a server unreviewed', () => {
    (state.collections[0] as { apilixPendingEvent?: unknown }).apilixPendingEvent = [{ listen: 'test', script: { type: '', exec: ['x()'] } }];
    render(<SchedulesPanel />);
    expect(screen.queryByText('Review')).toBeNull(); // not scheduled yet
    fireEvent.click(screen.getByText('+ New schedule'));
    fillValid();
    fireEvent.click(screen.getByText('Create'));
    expect(screen.getByText('Review')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Export for a server'));
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('Review the disabled scripts'));
    expect(saveFile).not.toHaveBeenCalled();
  });

  it('asks before a schedule calls the AI', () => {
    const before = state.flows;
    state.flows = [...before, { id: 'ai', name: 'Sort', version: 1, nodes: [{ id: 's', type: 'start', x: 0, y: 0, data: {} }, { id: 'i', type: 'ai', x: 0, y: 0, data: { name: 'k', prompt: 'x' } }], edges: [{ id: 'e', from: 's', out: 'next', to: 'i' }] } as never];
    try {
      render(<SchedulesPanel />);
      fireEvent.click(screen.getByText('+ New schedule'));
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Buy' } });
      fireEvent.change(screen.getByLabelText('Run'), { target: { value: 'flow' } });
      fireEvent.change(screen.getByLabelText('Flow'), { target: { value: 'ai' } });
      const box = () => screen.queryByLabelText(/Let the AI blocks of this flow call the AI/);
      expect(screen.getByText(/this schedule does not run/)).toBeInTheDocument();
      fireEvent.click(box()!);
      expect(screen.getByText(/are off in Settings/)).toBeInTheDocument();
      // another flow is another question
      fireEvent.change(screen.getByLabelText('Flow'), { target: { value: 'f1' } });
      expect(box()).toBeNull();
      fireEvent.change(screen.getByLabelText('Flow'), { target: { value: 'ai' } });
      expect(box()).not.toBeChecked();
      fireEvent.click(box()!);
      fireEvent.click(screen.getByText('Create'));
      expect(stored()[0].allowAi).toBe(true);
    } finally { state.flows = before; }
  });

  it('runs a flow with values for its inputs', () => {
    render(<SchedulesPanel />);
    fireEvent.click(screen.getByText('+ New schedule'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Buy' } });
    fireEvent.change(screen.getByLabelText('Run'), { target: { value: 'flow' } });
    expect(screen.queryByLabelText('Collection')).toBeNull();
    expect(screen.queryByLabelText('Run preset')).toBeNull();
    expect(screen.getByText('Create')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Flow'), { target: { value: 'f1' } });
    expect(screen.getByLabelText('user')).toHaveAttribute('placeholder', 'ada');
    fireEvent.change(screen.getByLabelText('user'), { target: { value: 'bob' } });
    fireEvent.click(screen.getByText('Create'));
    expect(stored()).toEqual([expect.objectContaining({ name: 'Buy', flowId: 'f1', collectionId: '', inputs: { user: 'bob' } })]);
    expect(within(screen.getByTestId('schedule-detail')).getByText(/Checkout \(flow\) · every/)).toBeInTheDocument();
    // an input that is gone keeps the schedule from being saved until it is removed
    act(() => setSchedules(getScheduleSnapshot().schedules.map(s => ({ ...s, inputs: { old: '1' } }))));
    fireEvent.click(screen.getByText('Edit'));
    expect(screen.getByText('Save')).toBeDisabled();
    fireEvent.click(screen.getByText('Remove'));
    fireEvent.click(screen.getByText('Save'));
    expect(stored()[0].inputs).toBeUndefined();
  });

  it('says so when there is nothing, and creates a schedule that is kept on this machine', () => {
    render(<SchedulesPanel />);
    expect(screen.getByText('No schedule yet.')).toBeInTheDocument();
    fireEvent.click(screen.getByText('+ New schedule'));
    expect(screen.getByText('Create')).toBeDisabled();           // no name yet
    fillValid();
    fireEvent.change(screen.getByLabelText('Every'), { target: { value: '30m' } });
    fireEvent.change(screen.getByLabelText('Run preset'), { target: { value: 'p1' } });
    fireEvent.change(screen.getByLabelText('Environment'), { target: { value: 'e1' } });
    fireEvent.click(screen.getByText('Create'));
    expect(within(screen.getByTestId('schedule-list')).getByText('Shop health')).toBeInTheDocument();
    expect(within(screen.getByTestId('schedule-detail')).getByText('Shop health')).toBeInTheDocument(); // and it is the one shown
    expect(stored()).toEqual([expect.objectContaining({ name: 'Shop health', collectionId: 'c1', presetId: 'p1', environmentId: 'e1', every: '30m', enabled: true, alertAfter: 1, onRecovery: true })]);
  });

  it('explains what is wrong and does not save while it is', () => {
    render(<SchedulesPanel />);
    fireEvent.click(screen.getByText('+ New schedule'));
    fillValid();
    fireEvent.change(screen.getByLabelText('Every'), { target: { value: '5s' } });
    expect(screen.getByText(/Between 10s and 7d/)).toBeInTheDocument();
    expect(screen.getByText('Create')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Every'), { target: { value: '15m' } });
    fireEvent.click(screen.getByText('+ Add a webhook'));
    fireEvent.change(screen.getByLabelText('Webhook 1 URL'), { target: { value: 'http://evil.example/x' } });
    expect(screen.getByText(/must be https/)).toBeInTheDocument();
    expect(screen.getByText('Create')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Webhook 1 URL'), { target: { value: 'https://hooks.example/x' } });
    expect(screen.getByText('Create')).toBeEnabled();
  });

  it('hides the webhook URL unless asked, and never prints it in the list', () => {
    render(<SchedulesPanel />);
    fireEvent.click(screen.getByText('+ New schedule'));
    fillValid();
    fireEvent.click(screen.getByText('+ Add a webhook'));
    fireEvent.change(screen.getByLabelText('Webhook 1 URL'), { target: { value: 'https://hooks.example/SECRETPATH' } });
    expect(screen.getByLabelText('Webhook 1 URL')).toHaveAttribute('type', 'password');
    fireEvent.click(screen.getByLabelText('Show URLs'));
    expect(screen.getByLabelText('Webhook 1 URL')).toHaveAttribute('type', 'text');
    fireEvent.click(screen.getByText('Create'));
    expect(document.body.textContent).not.toContain('SECRETPATH');
  });

  function withOne() {
    render(<SchedulesPanel />);
    fireEvent.click(screen.getByText('+ New schedule'));
    fillValid();
    fireEvent.click(screen.getByText('Create'));
    return getScheduleSnapshot().schedules[0];
  }

  it('shows what the server reports: status, next run, failing since, the history with failures', () => {
    const s = withOne();
    const now = Date.now();
    act(() => setServerState({ statuses: [{
      id: s.id, name: s.name, enabled: true, everyMs: 900000, running: false, nextRunAt: now + 240_000,
      webhooks: [{ format: 'slack', host: 'hooks.slack.com' }],
      alertState: { status: 'fail', consecutive: 3, since: now - 3_600_000, alerting: true, undelivered: true },
      history: [{ at: now - 60_000, durationMs: 120, manual: false, status: 'fail', requests: 2, failedRequests: 1, alert: 'failing', failures: [{ request: 'A', method: 'GET', url: 'https://x/a', status: 500, failedTests: ['is 200'] }] }],
    }] }));
    expect(within(screen.getByTestId('schedule-detail')).getByLabelText('Status: fail')).toBeInTheDocument();
    expect(within(screen.getByTestId('schedule-detail')).getByText(/every 15m/)).toBeInTheDocument();
    expect(screen.getByText(/next run in 4m/)).toBeInTheDocument();
    expect(screen.getByText(/alerts to hooks.slack.com/)).toBeInTheDocument();
    expect(screen.getByText(/Failing since 1h ago \(3 runs\)/)).toBeInTheDocument();
    expect(screen.getByText(/could not be delivered to every webhook/)).toBeInTheDocument();
    expect(screen.getByText(/GET https:\/\/x\/a → 500 · is 200/)).toBeInTheDocument();
  });

  it('shows why a schedule is not running, and a server problem', () => {
    const s = withOne();
    act(() => setServerState({ skipped: { [s.id]: 'The collection no longer exists' }, error: 'boom' }));
    expect(screen.getByText(/Not running: The collection no longer exists/)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('could not be sent to the local server: boom');
    expect(screen.getByText('Run now')).toBeDisabled();
  });

  it('runs now through the server and reports the refusals', async () => {
    const s = withOne();
    act(() => setServerState({ statuses: [{ id: s.id, name: s.name, enabled: true, everyMs: 900000, running: false, nextRunAt: Date.now() + 1000, webhooks: [], alertState: { status: 'unknown', consecutive: 0, since: null, alerting: false, undelivered: false }, history: [] }] }));
    runScheduleNow.mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(screen.getByText('Run now')); });
    expect(runScheduleNow).toHaveBeenCalledWith(s.id);
    expect(toast.success).toHaveBeenCalled();
    runScheduleNow.mockRejectedValueOnce({ response: { status: 429 } });
    await act(async () => { fireEvent.click(screen.getByText('Run now')); });
    expect(toast.warning).toHaveBeenCalledWith(expect.stringMatching(/Too many runs/));
  });

  it('exports the schedules as a folder for a server, without the webhook URL', async () => {
    render(<SchedulesPanel />);
    expect(screen.getByText('Export for a server')).toBeDisabled();
    cleanup();
    act(() => { setSchedules([{ id: 's1', name: 'Shop health', collectionId: 'c1', every: '15m', enabled: true, webhooks: [{ url: 'https://hooks.example.com/SECRETSECRET', format: 'slack' }], alertAfter: 1, onRecovery: true }]); });
    render(<SchedulesPanel />);
    saveFile.mockResolvedValue({ ok: true, canceled: false });
    await act(async () => { fireEvent.click(screen.getByText('Export for a server')); });
    expect(saveFile).toHaveBeenCalledTimes(1);
    const [name, bytes] = saveFile.mock.calls[0] as [string, Uint8Array];
    expect(name).toBe('apilix-monitor.tar');
    const body = new TextDecoder().decode(bytes);
    expect(body).toContain('APILIX_WEBHOOK_SHOP_HEALTH_1');
    expect(body).not.toContain('SECRETSECRET');
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/1 schedule\(s\) exported/));
  });

  it('says that only the schedules of the active workspace run', () => {
    render(<SchedulesPanel />);
    expect(screen.getByText(/only those of the active workspace/)).toBeInTheDocument();
  });

  it('does not export when every schedule is paused', async () => {
    act(() => { setSchedules([{ id: 's1', name: 'Shop health', collectionId: 'c1', every: '15m', enabled: false, webhooks: [], alertAfter: 1, onRecovery: true }]); });
    render(<SchedulesPanel />);
    await act(async () => { fireEvent.click(screen.getByText('Export for a server')); });
    expect(saveFile).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(expect.stringMatching(/Nothing to export/));
  });

  it('pauses, resumes and deletes after a confirmation', () => {
    withOne();
    fireEvent.click(screen.getByText('Pause'));
    expect(stored()[0].enabled).toBe(false);
    expect(within(screen.getByTestId('schedule-detail')).getByText('paused')).toBeInTheDocument();
    expect(within(screen.getByTestId('schedule-list')).getByText('paused')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Resume'));
    expect(stored()[0].enabled).toBe(true);
    fireEvent.click(screen.getByText('Delete'));
    expect(stored()).toHaveLength(1);                                 // not yet
    fireEvent.click(within(screen.getByText('Delete this schedule?').closest('div')!.parentElement!).getByText('Delete'));
    expect(stored()).toEqual([]);
  });

  it('keeps each workspace\'s schedules apart', () => {
    withOne();
    cleanup();
    loadSchedulesFor('w2');
    render(<SchedulesPanel />);
    expect(screen.getByText('No schedule yet.')).toBeInTheDocument();
    loadSchedulesFor('w1');
  });

  it('creates a preset from the form, uses it, and takes it back out of the collection when the schedule is cancelled', () => {
    render(<SchedulesPanel />);
    fireEvent.click(screen.getByText('+ New schedule'));
    fillValid();
    fireEvent.click(screen.getByText('or create a preset…'));
    fireEvent.change(screen.getByLabelText('Preset name'), { target: { value: 'Nightly' } });
    fireEvent.click(screen.getByLabelText(/^A$/));
    fireEvent.click(screen.getByText('Save preset'));
    const added = dispatch.mock.calls.map(c => c[0]).find(a => a.type === 'UPDATE_COLLECTION');
    expect(added.payload.apilix.presets.map((p: { name: string }) => p.name)).toEqual(['Smoke', 'Nightly']);
    expect(screen.getByLabelText('Run preset')).toHaveValue('abc123');
    fireEvent.click(screen.getAllByText('Cancel').at(-1)!);
    expect((state.collections[0].apilix.presets as Array<{ name: string }>).map(p => p.name)).toEqual(['Smoke']);
  });

  it('keeps the preset the saved schedule uses, and drops the other ones made in the form', () => {
    render(<SchedulesPanel />);
    fireEvent.click(screen.getByText('+ New schedule'));
    fillValid();
    fireEvent.click(screen.getByText('or create a preset…'));
    fireEvent.change(screen.getByLabelText('Preset name'), { target: { value: 'Nightly' } });
    fireEvent.click(screen.getByLabelText(/^A$/));
    fireEvent.click(screen.getByText('Save preset'));
    fireEvent.change(screen.getByLabelText('Run preset'), { target: { value: 'p1' } }); // finally the existing one
    fireEvent.click(screen.getByText('Create'));
    expect((state.collections[0].apilix.presets as Array<{ name: string }>).map(p => p.name)).toEqual(['Smoke']);
    expect(stored()[0].presetId).toBe('p1');
  });

  it('keeps the new preset once the schedule using it is saved', () => {
    render(<SchedulesPanel />);
    fireEvent.click(screen.getByText('+ New schedule'));
    fillValid();
    fireEvent.click(screen.getByText('or create a preset…'));
    fireEvent.change(screen.getByLabelText('Preset name'), { target: { value: 'Nightly' } });
    fireEvent.click(screen.getByLabelText(/^A$/));
    fireEvent.click(screen.getByText('Save preset'));
    fireEvent.click(screen.getByText('Create'));
    expect((state.collections[0].apilix.presets as Array<{ name: string }>).map(p => p.name)).toEqual(['Smoke', 'Nightly']);
    expect(stored()[0].presetId).toBe('abc123');
  });

  it('a paused schedule that never ran says it is paused', () => {
    setSchedules([{ id: 's1', name: 'Idle', collectionId: 'c1', every: '15m', enabled: false, webhooks: [], alertAfter: 1, onRecovery: true }]);
    render(<SchedulesPanel />);
    expect(within(screen.getByTestId('schedule-detail')).getByLabelText('Status: no result yet')).toHaveAttribute('title', expect.stringContaining('Paused'));
  });

  describe('list on the left, detail and editor on the right', () => {
    const two = () => setSchedules([
      { id: 's1', name: 'Alpha', collectionId: 'c1', every: '15m', enabled: true, webhooks: [], alertAfter: 1, onRecovery: true },
      { id: 's2', name: 'Beta', collectionId: 'c1', every: '1h', enabled: true, webhooks: [], alertAfter: 1, onRecovery: true },
    ]);
    const detail = () => within(screen.getByTestId('schedule-detail'));
    const rows = () => screen.getAllByTestId('schedule-row');

    it('lists every schedule, shows the first one, and shows the one clicked', () => {
      two(); render(<SchedulesPanel />);
      expect(rows().map(r => r.textContent)).toEqual([expect.stringContaining('Alpha'), expect.stringContaining('Beta')]);
      expect(detail().getByRole('heading', { name: 'Alpha' })).toBeInTheDocument();
      fireEvent.click(rows()[1]);
      expect(detail().getByRole('heading', { name: 'Beta' })).toBeInTheDocument();
      expect(rows()[1]).toHaveAttribute('aria-current', 'true');
    });

    it('edits in the right pane while the list stays, locked, and shows the saved schedule afterwards', () => {
      two(); render(<SchedulesPanel />);
      fireEvent.click(rows()[1]);
      fireEvent.click(detail().getByText('Edit'));
      expect(screen.getByLabelText('Edit schedule')).toBeInTheDocument();
      expect(screen.queryByTestId('schedule-detail')).toBeNull();
      expect(rows()).toHaveLength(2);
      rows().forEach(r => expect(r).toBeDisabled());
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Beta renamed' } });
      fireEvent.click(screen.getByText('Save'));
      expect(detail().getByRole('heading', { name: 'Beta renamed' })).toBeInTheDocument();
      rows().forEach(r => expect(r).toBeEnabled());
      expect(stored().map((x: { name: string }) => x.name)).toEqual(['Alpha', 'Beta renamed']);
    });

    it('opens a new schedule in the right pane and selects it once created; cancelling keeps what was shown', () => {
      two(); render(<SchedulesPanel />);
      fireEvent.click(rows()[1]);
      fireEvent.click(screen.getByText('+ New schedule'));
      expect(screen.getByLabelText('New schedule')).toBeInTheDocument();
      fireEvent.click(screen.getByText('Cancel'));
      expect(detail().getByRole('heading', { name: 'Beta' })).toBeInTheDocument();
      fireEvent.click(screen.getByText('+ New schedule'));
      fillValid();
      fireEvent.click(screen.getByText('Create'));
      expect(rows()).toHaveLength(3);
      expect(detail().getByRole('heading', { name: 'Shop health' })).toBeInTheDocument();
    });

    it('shows the neighbour of a deleted schedule: the next one, else the previous one', () => {
      setSchedules([
        { id: 's1', name: 'Alpha', collectionId: 'c1', every: '15m', enabled: true, webhooks: [], alertAfter: 1, onRecovery: true },
        { id: 's2', name: 'Beta', collectionId: 'c1', every: '1h', enabled: true, webhooks: [], alertAfter: 1, onRecovery: true },
        { id: 's3', name: 'Gamma', collectionId: 'c1', every: '1h', enabled: true, webhooks: [], alertAfter: 1, onRecovery: true },
      ]);
      render(<SchedulesPanel />);
      const del = () => { fireEvent.click(detail().getByText('Delete')); fireEvent.click(within(screen.getByText('Delete this schedule?').closest('div')!.parentElement!).getByText('Delete')); };
      fireEvent.click(rows()[1]); del(); // Beta goes: Gamma is shown, not Alpha
      expect(detail().getByRole('heading', { name: 'Gamma' })).toBeInTheDocument();
      del(); // Gamma, the last one, goes: the previous one is shown
      expect(detail().getByRole('heading', { name: 'Alpha' })).toBeInTheDocument();
    });

    it('falls back to the first schedule when the shown one disappears from the list', () => {
      two(); render(<SchedulesPanel />);
      fireEvent.click(rows()[1]);
      act(() => setSchedules([{ id: 's1', name: 'Alpha', collectionId: 'c1', every: '15m', enabled: true, webhooks: [], alertAfter: 1, onRecovery: true }]));
      expect(detail().getByRole('heading', { name: 'Alpha' })).toBeInTheDocument();
      act(() => setSchedules([]));
      expect(screen.queryByTestId('schedule-detail')).toBeNull();
      expect(screen.getByText(/Select a schedule/)).toBeInTheDocument();
    });

    it('shows the next schedule when the shown one is deleted', () => {
      two(); render(<SchedulesPanel />);
      fireEvent.click(rows()[1]);
      fireEvent.click(detail().getByText('Delete'));
      fireEvent.click(within(screen.getByText('Delete this schedule?').closest('div')!.parentElement!).getByText('Delete'));
      expect(rows()).toHaveLength(1);
      expect(detail().getByRole('heading', { name: 'Alpha' })).toBeInTheDocument();
    });
  });

  describe('from a run', () => {
    const run = (config = {}) => ({
      id: 'r1', summary: { requests: 1, passed: 1, failed: 0, errors: 0 }, iterations: [{ iteration: 1, dataRow: {}, results: [{ requestId: 'a', name: 'A', url: 'http://x', testResults: [{ name: 't', passed: true, error: null }] }] }],
      config: { collectionId: 'c1', selectedRequestIds: ['a'], executionOrder: ['a'], iterations: 3, delay: 0, executeChildRequests: false, conditionalExecution: true, environmentId: 'e1', ...config },
    });

    it('opens the form filled in, and keeps the options as a preset only when the schedule is created', () => {
      state.runToSchedule = run();
      const { rerender } = render(<SchedulesPanel />);
      expect(dispatch).toHaveBeenCalledWith({ type: 'CLEAR_SCHEDULE_RUN' });
      expect(screen.getByLabelText('Name')).toHaveValue('Shop (Prod)');
      expect(screen.getByLabelText('Environment')).toHaveValue('e1');
      expect(screen.getByLabelText('Run preset')).toHaveDisplayValue('Same as the run (new preset)');
      expect(state.collections[0].apilix.presets).toHaveLength(1);

      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'smoke' } }); // a preset has this name
      expect(screen.getByText(/3 iterations.*smoke 2/)).toBeInTheDocument();
      fireEvent.click(screen.getByText('Create'));
      rerender(<SchedulesPanel />);
      const added = state.collections[0].apilix.presets[1] as unknown as { id: string; name: string; iterations: number };
      expect(added).toMatchObject({ name: 'smoke 2', iterations: 3 });
      expect(stored()).toMatchObject([{ name: 'smoke', collectionId: 'c1', environmentId: 'e1', presetId: added.id }]);
    });

    it('leaves the collection alone on Cancel, or with another preset', () => {
      state.runToSchedule = run();
      render(<SchedulesPanel />);
      fireEvent.change(screen.getByLabelText('Run preset'), { target: { value: 'p1' } });
      fireEvent.click(screen.getByText('Create'));
      expect(stored()).toMatchObject([{ presetId: 'p1' }]);
      cleanup();
      render(<SchedulesPanel />);
      fireEvent.click(screen.getByText('Cancel'));
      expect(stored()).toHaveLength(1);
      expect(state.collections).toEqual(initialCollections);
    });

    it('says what the schedule will not do like the run', () => {
      state.runToSchedule = run({ mockServer: true });
      render(<SchedulesPanel />);
      expect(within(screen.getByLabelText('Differences with the run')).getByText(/mock server/)).toBeInTheDocument();
    });

    it('drops the remarks that no longer hold', () => {
      state.runToSchedule = run({ environmentId: 'gone', rerunOf: { id: 'x', name: 'x' } });
      render(<SchedulesPanel />);
      expect(screen.getByText(/only repeated the failed/)).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Run preset'), { target: { value: 'p1' } });
      expect(screen.queryByText(/only repeated the failed/)).toBeNull();
      expect(screen.getByText(/environment of the run/)).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Environment'), { target: { value: 'e1' } });
      expect(screen.queryByLabelText('Differences with the run')).toBeNull();
    });

    it('opens nothing when the workspace is full', () => {
      setSchedules(Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, name: `S${i}`, collectionId: 'c1', every: '1h', enabled: true, webhooks: [], alertAfter: 1, onRecovery: true })));
      state.runToSchedule = run();
      render(<SchedulesPanel />);
      expect(screen.queryByLabelText('Name')).toBeNull();
      expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('at most 20'));
    });
  });
});

describe('a schedule made from a flow', () => {
  it('opens the form filled in: what is left is how often; cancelling keeps nothing', () => {
    localStorage.setItem('apilix_flow_inputs_w1', JSON.stringify([['f1', { user: 'bob', gone: 'x' }]]));
    state.flowToSchedule = { flowId: 'f1' };
    const { rerender } = render(<SchedulesPanel />);
    expect(dispatch).toHaveBeenCalledWith({ type: 'CLEAR_SCHEDULE_FLOW' });
    state.flowToSchedule = null; rerender(<SchedulesPanel />);
    expect(screen.getByText(/Filled in from the flow/)).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Checkout');
    expect(screen.getByLabelText('Flow')).toHaveValue('f1');
    expect(screen.getByLabelText('Environment')).toHaveValue('e1');
    expect(screen.getByLabelText('user')).toHaveValue('bob');
    fireEvent.click(screen.getByText('Cancel'));
    expect(stored()).toEqual([]);
  });

  it('does not show a secret default', () => {
    const start = state.flows[0].nodes[0].data as { inputs?: unknown };
    const was = start.inputs;
    start.inputs = [{ name: 'apiToken', value: 'sk-LITERAL' }];
    state.flowToSchedule = { flowId: 'f1' };
    const { container } = render(<SchedulesPanel />);
    expect(screen.getByLabelText('apiToken')).toHaveAttribute('type', 'password');
    expect(container.innerHTML).not.toContain('sk-LITERAL');
    start.inputs = was;
  });

  it('shows the schedule that was chosen', () => {
    const one = { collectionId: '', flowId: 'f1', every: '1h', enabled: true, webhooks: [], alertAfter: 1, onRecovery: true };
    act(() => setSchedules([{ ...one, id: 'a', name: 'First' }, { ...one, id: 'b', name: 'Second' }]));
    state.flowToSchedule = { flowId: 'f1', scheduleId: 'b' };
    render(<SchedulesPanel />);
    expect(within(screen.getByTestId('schedule-detail')).getByText('Second')).toBeInTheDocument();
    expect(screen.queryByText('Create')).toBeNull();
  });
});
