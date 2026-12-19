// @vitest-environment jsdom

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('../store', () => ({ useApp: () => ({ state: { settings: {}, workspaces: [], activeWorkspaceId: '' }, dispatch: vi.fn() }) }));
vi.mock('../api', () => ({ API_BASE: '/api' }));

import SettingsModal from './SettingsModal';

const w = window as unknown as { electronAPI?: unknown };
afterEach(() => { cleanup(); delete w.electronAPI; });

describe('SettingsModal: desktop-only tabs', () => {
  it('has no Terminal or Agent tab in a plain browser', () => {
    render(<SettingsModal onClose={() => {}} initialTab="agent" />);
    expect(screen.getByRole('button', { name: 'Appearance' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Terminal' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull();
    expect(screen.queryByText('Agent access (MCP)')).toBeNull();
    // A link straight to the Agent tab opens the first tab instead of an empty body.
    expect(screen.getByText(/Theme/i)).toBeInTheDocument();
  });

  it('shows them in the desktop app', () => {
    w.electronAPI = {
      terminalStart: () => {},
      mcpGetAccess: () => Promise.resolve({ enabled: false }),
      mcpOnState: () => () => {},
      mcpSetAccess: () => Promise.resolve(false),
    };
    render(<SettingsModal onClose={() => {}} />);
    expect(screen.getByRole('button', { name: 'Terminal' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Agent' })).toBeInTheDocument();
  });
});
