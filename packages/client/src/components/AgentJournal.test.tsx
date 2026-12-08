// @vitest-environment jsdom

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import AgentJournal from './AgentJournal';
import * as support from '../utils/agentSupport';

vi.mock('../utils/agentSupport', () => ({ readJournal: vi.fn(), clearJournal: vi.fn(async () => {}), subscribeJournal: vi.fn(() => () => {}) }));
afterEach(cleanup);

describe('AgentJournal', () => {
  it('lists entries, filters them and clears only on the second click', async () => {
    vi.mocked(support.readJournal).mockResolvedValue([
      { at: '2026-12-08T10:00:00Z', tool: 'run_request', outcome: 'ok', workspaceId: 'w1', runs: [{ method: 'GET', host: 'api.test', status: 200, durationMs: 5, passed: 1, failed: 0, error: false }, { method: 'GET', host: 'blocked.test', status: 0, durationMs: 3, passed: 0, failed: 0, error: true }] },
      { at: '2026-12-08T09:00:00Z', tool: 'upsert_request', outcome: 'refused', workspaceId: 'w1', changes: ['+ request "<img src=x>"'] },
    ]);
    const user = userEvent.setup();
    render(<AgentJournal workspaces={[{ id: 'w1', name: 'Main' }]} />);
    expect(await screen.findByText(/GET api\.test → 200/)).toBeInTheDocument();
    expect(screen.getByText(/GET blocked\.test → request failed/)).toBeInTheDocument();
    expect(screen.getByText('+ request "<img src=x>"')).toBeInTheDocument(); // text, not markup
    await user.selectOptions(screen.getByLabelText('Result'), 'refused');
    expect(screen.queryByText(/GET api\.test/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Clear' }));
    expect(support.clearJournal).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Click again to clear' }));
    await waitFor(() => expect(support.clearJournal).toHaveBeenCalledTimes(1));
  });
});
