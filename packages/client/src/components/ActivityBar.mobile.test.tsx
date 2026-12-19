// @vitest-environment jsdom

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

vi.mock('../store', () => ({
  useApp: () => ({ state: { view: 'request', workspaces: [], activeWorkspaceId: '' }, dispatch: vi.fn() }),
}));

import ActivityBar from './ActivityBar';

afterEach(() => cleanup());

const props = { settingsTheme: 'dark' as const, cookieManagerOpen: false, onToggleCookieManager: () => {}, onToggleTheme: () => {}, onOpenSettings: () => {} };

describe('ActivityBar on a phone', () => {
  it('is a horizontal bar along the bottom, without the logo', () => {
    render(<ActivityBar {...props} mobile />);
    const bar = screen.getByTestId('activity-bar');
    expect(bar.className).toContain('flex-row');
    expect(bar.className).toContain('overflow-x-auto');
    expect(screen.queryByAltText('Apilix')).toBeNull();
    expect(screen.getByTitle('Runner')).toBeInTheDocument();
    expect(screen.getByTitle('Settings')).toBeInTheDocument();
  });

  it('keeps the vertical column with the logo on a desktop', () => {
    render(<ActivityBar {...props} />);
    expect(screen.getByTestId('activity-bar').className).toContain('flex-col');
    expect(screen.getByAltText('Apilix')).toBeInTheDocument();
  });

  it('tapping Requests again (already active) calls onActiveTap, not onNavigate', () => {
    const onActiveTap = vi.fn();
    const onNavigate = vi.fn();
    render(<ActivityBar {...props} mobile onActiveTap={onActiveTap} onNavigate={onNavigate} />);
    fireEvent.click(screen.getByTitle('Requests'));
    expect(onActiveTap).toHaveBeenCalledTimes(1);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('does not call onActiveTap on a desktop', () => {
    const onActiveTap = vi.fn();
    render(<ActivityBar {...props} onActiveTap={onActiveTap} />);
    fireEvent.click(screen.getByTitle('Requests'));
    expect(onActiveTap).not.toHaveBeenCalled();
  });
});
