// @vitest-environment jsdom

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('../store', () => ({
  useApp: () => ({ state: { view: 'request', workspaces: [], activeWorkspaceId: '' }, dispatch: vi.fn() }),
}));

import ActivityBar from './ActivityBar';

const w = window as unknown as { electronAPI?: unknown };
afterEach(() => { cleanup(); delete w.electronAPI; });
const props = { settingsTheme: 'dark' as const, cookieManagerOpen: false, onToggleCookieManager: () => {}, onToggleTheme: () => {}, onOpenSettings: () => {} };

describe('ActivityBar: desktop-only views', () => {
  it('hides Capture in a plain browser and keeps the others', () => {
    render(<ActivityBar {...props} />);
    expect(screen.queryByTitle('Capture')).toBeNull();
    expect(screen.getByTitle('Mock')).toBeInTheDocument();
    expect(screen.getByTitle('Database')).toBeInTheDocument();
  });

  it('shows Capture in the desktop app', () => {
    w.electronAPI = { cdpLaunchChrome: () => {} };
    render(<ActivityBar {...props} />);
    expect(screen.getByTitle('Capture')).toBeInTheDocument();
  });
});
