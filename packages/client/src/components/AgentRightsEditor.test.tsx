// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import AgentRightsEditor from './AgentRightsEditor';
import type { AppSettings, Workspace } from '../types';

const workspaces = [{ id: 'w1', name: 'Main' }, { id: 'w2', name: 'Other' }] as unknown as Workspace[];
const hello = { at: 1, rights: [], policy: { version: 1, global: { requests: ['read', 'write'], environments: ['read'], docs: ['read'], runner: ['read'] } } };

function setup(s: Partial<AppSettings>) {
  const u = vi.fn();
  render(<AgentRightsEditor s={s as AppSettings} u={u} disabled={false} hello={hello} workspaces={workspaces} />);
  return u;
}

afterEach(cleanup);

describe('AgentRightsEditor', () => {
  it('turning it on starts from the rights the server runs with', () => {
    const u = setup({});
    fireEvent.click(screen.getByLabelText(/Manage the rights of the MCP server here/));
    const patch = u.mock.calls[0][0];
    expect(patch.agentRightsManaged).toBe(true);
    expect(patch.agentRights.global.requests).toEqual(['read', 'write']);
  });

  it('shows no grid while the command-line rights apply', () => {
    setup({});
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('edits a right, and refuses (and does not save) an inconsistent grid', () => {
    const doc = { version: 1, global: { requests: ['read'], environments: [], docs: ['read'], runner: ['read'], databases: [] } };
    const u = setup({ agentRightsManaged: true, agentRights: doc });
    fireEvent.click(screen.getByLabelText('Database connections read'));
    expect(u).toHaveBeenCalledTimes(1);
    expect(u.mock.calls[0][0].agentRights.global.databases).toEqual(['read']);
    // running requests without any host is not applied yet, but kept...
    fireEvent.click(screen.getByLabelText('Running requests execute'));
    expect(screen.getByRole('alert')).toHaveTextContent(/hosts/);
    expect(u).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Running requests execute')).toBeChecked();
    // ...and applied together with the hosts once consistent
    fireEvent.change(screen.getByLabelText('Allowed hosts'), { target: { value: 'api.test' } });
    expect(u).toHaveBeenCalledTimes(2);
    const saved = u.mock.calls[1][0].agentRights.global.runner;
    expect(saved).toEqual({ rights: ['read', 'execute'], allowHosts: ['api.test'] });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a workspace can have its own rights', () => {
    const doc = { version: 1, global: { requests: ['read'], environments: [], docs: ['read'], runner: ['read'] } };
    const u = setup({ agentRightsManaged: true, agentRights: doc });
    fireEvent.change(screen.getByLabelText('Applies to'), { target: { value: 'w2' } });
    expect(screen.getByLabelText('Collections and requests write')).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Own rights for this workspace'));
    expect(Object.keys(u.mock.calls[0][0].agentRights.workspaces)).toEqual(['w2']);
  });
});
