// @vitest-environment jsdom

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import RunReportMenu from './RunReportMenu';

afterEach(cleanup);

describe('RunReportMenu', () => {
  it('exports the chosen format with credentials masked by default', async () => {
    const onExport = vi.fn();
    render(<RunReportMenu onExport={onExport} />);
    await userEvent.click(screen.getByText('Export report'));
    await userEvent.click(screen.getByText('HTML report'));
    expect(onExport).toHaveBeenCalledWith('html', false);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('keeps the credentials only when the box is unchecked', async () => {
    const onExport = vi.fn();
    render(<RunReportMenu onExport={onExport} />);
    await userEvent.click(screen.getByText('Export report'));
    const box = screen.getByLabelText(/Mask credentials/);
    expect(box).toBeChecked();
    await userEvent.click(box);
    await userEvent.click(screen.getByText('JSON report'));
    expect(onExport).toHaveBeenCalledWith('json', true);
  });

  it('offers the three formats and closes on Escape', async () => {
    render(<RunReportMenu onExport={vi.fn()} />);
    await userEvent.click(screen.getByText('Export report'));
    expect(screen.getAllByRole('menuitem').map(i => i.textContent)).toEqual([
      expect.stringContaining('HTML report'), expect.stringContaining('JSON report'), expect.stringContaining('JUnit XML'),
    ]);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('is disabled without a finished run', async () => {
    render(<RunReportMenu disabled onExport={vi.fn()} />);
    expect(screen.getByText('Export report').closest('button')).toBeDisabled();
  });
});
