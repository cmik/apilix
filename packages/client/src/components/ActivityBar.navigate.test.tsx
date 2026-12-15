// @vitest-environment jsdom

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const dispatch = vi.fn();
vi.mock('../store', () => ({
  useApp: () => ({ state: { view: 'request', workspaces: [], activeWorkspaceId: '' }, dispatch }),
}));

import ActivityBar from './ActivityBar';

afterEach(() => { cleanup(); dispatch.mockClear(); });

const props = { settingsTheme: 'dark' as const, cookieManagerOpen: false, onToggleCookieManager: () => {}, onToggleTheme: () => {}, onOpenSettings: () => {} };

describe('ActivityBar onNavigate', () => {
  it('tells the app a view was picked, so a folded side panel can open', () => {
    const onNavigate = vi.fn();
    render(<ActivityBar {...props} onNavigate={onNavigate} />);
    fireEvent.click(screen.getByTitle('Runner'));
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it('works without the callback', () => {
    render(<ActivityBar {...props} />);
    expect(() => fireEvent.click(screen.getByTitle('Runner'))).not.toThrow();
  });
});

describe('ActivityBar onNavigate on the current view', () => {
  it('does not fire when the clicked view is already the active one', () => {
    const onNavigate = vi.fn();
    render(<ActivityBar {...props} onNavigate={onNavigate} />);
    fireEvent.click(screen.getByTitle('Requests'));
    expect(onNavigate).not.toHaveBeenCalled();
  });
});
