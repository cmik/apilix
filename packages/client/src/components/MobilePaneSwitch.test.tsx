// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import MobilePaneSwitch from './MobilePaneSwitch';

afterEach(() => cleanup());

describe('MobilePaneSwitch', () => {
  it('marks the current pane and switches on tap', async () => {
    const onChange = vi.fn();
    render(<MobilePaneSwitch pane="request" onChange={onChange} status={200} />);
    expect(screen.getByRole('tab', { name: 'Request' })).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(screen.getByRole('tab', { name: /Response/ }));
    expect(onChange).toHaveBeenCalledWith('response');
  });

  it('shows the status of the last response, red when it failed', () => {
    const { rerender } = render(<MobilePaneSwitch pane="request" onChange={() => {}} status={200} />);
    expect(screen.getByText('200')).toHaveClass('text-green-400');
    rerender(<MobilePaneSwitch pane="request" onChange={() => {}} status={500} />);
    expect(screen.getByText('500')).toHaveClass('text-red-400');
  });

  it('shows a busy mark instead of the status while sending', () => {
    render(<MobilePaneSwitch pane="request" onChange={() => {}} status={200} loading />);
    expect(screen.queryByText('200')).toBeNull();
    expect(screen.getByText('…')).toBeInTheDocument();
  });
});
