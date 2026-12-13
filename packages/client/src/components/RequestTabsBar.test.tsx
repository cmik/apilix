// @vitest-environment jsdom

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import RequestTabsBar from './RequestTabsBar';

const TABS = ['Params', 'Auth', 'Headers', 'Body', 'Pre-request', 'Tests', 'Assertions', 'Schema', 'Settings', 'Docs'];

afterEach(() => cleanup());

describe('RequestTabsBar', () => {
  it('keeps every tab, never shrinking or wrapping them, and scrolls sideways when the pane is narrow', () => {
    render(<RequestTabsBar tabs={TABS} active="Params" onSelect={() => {}} />);
    const bar = screen.getByRole('tablist');
    expect(bar.className).toContain('overflow-x-auto');
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map(t => t.textContent)).toEqual(TABS);
    for (const t of tabs) { expect(t.className).toContain('shrink-0'); expect(t.className).toContain('whitespace-nowrap'); }
  });

  it('selects a tab and marks the active one', () => {
    const onSelect = vi.fn();
    render(<RequestTabsBar tabs={TABS} active="Body" onSelect={onSelect} />);
    expect(screen.getByRole('tab', { name: 'Body' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Auth' })).toHaveAttribute('aria-selected', 'false');
    fireEvent.click(screen.getByRole('tab', { name: 'Auth' }));
    expect(onSelect).toHaveBeenCalledWith('Auth');
  });

  it('brings the active tab into view when it changes', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const { rerender } = render(<RequestTabsBar tabs={TABS} active="Params" onSelect={() => {}} />);
    scroll.mockClear();
    rerender(<RequestTabsBar tabs={TABS} active="Docs" onSelect={() => {}} />);
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    expect(scroll.mock.contexts[0]).toBe(screen.getByRole('tab', { name: 'Docs' }));
  });

  it('shows the syntax-error dot on the tabs that have one', () => {
    render(<RequestTabsBar tabs={TABS} active="Params" onSelect={() => {}} errors={new Set(['Tests'])} />);
    expect(screen.getByRole('tab', { name: 'Tests' }).querySelector('[title="Syntax error in script"]')).not.toBeNull();
    expect(screen.getByRole('tab', { name: 'Params' }).querySelector('[title="Syntax error in script"]')).toBeNull();
  });
});
