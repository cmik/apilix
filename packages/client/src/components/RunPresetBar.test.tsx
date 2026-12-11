// @vitest-environment jsdom

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import RunPresetBar from './RunPresetBar';
import type { RunPreset } from '../types';

afterEach(cleanup);

const presets: RunPreset[] = [{ id: 'p1', name: 'Smoke' }, { id: 'p2', name: 'Full' }];

function setup(activeId: string | null = null, list = presets) {
  const handlers = { onApply: vi.fn(), onSaveNew: vi.fn(), onUpdate: vi.fn(), onRename: vi.fn(), onDelete: vi.fn() };
  render(<RunPresetBar presets={list} activeId={activeId} {...handlers} />);
  return handlers;
}

describe('RunPresetBar', () => {
  it('applies the chosen preset', async () => {
    const h = setup();
    await userEvent.selectOptions(screen.getByLabelText('Preset'), 'p2');
    expect(h.onApply).toHaveBeenCalledWith('p2');
    expect(screen.queryByText('Update')).not.toBeInTheDocument();
  });

  it('saves a new preset, refusing an empty or taken name', async () => {
    const h = setup();
    await userEvent.click(screen.getByText('Save as…'));
    const input = screen.getByLabelText('New preset');
    expect(screen.getByText('Save')).toBeDisabled();
    await userEvent.type(input, 'smoke');
    expect(screen.getByText('A preset already has this name.')).toBeInTheDocument();
    expect(screen.getByText('Save')).toBeDisabled();
    await userEvent.clear(input);
    await userEvent.type(input, 'Nightly{Enter}');
    expect(h.onSaveNew).toHaveBeenCalledWith('Nightly');
    expect(screen.getByLabelText('Preset')).toBeInTheDocument();
  });

  it('updates, renames and deletes the active preset', async () => {
    const h = setup('p1');
    await userEvent.click(screen.getByText('Update'));
    expect(h.onUpdate).toHaveBeenCalledWith('p1');

    await userEvent.click(screen.getByText('Rename'));
    const input = screen.getByLabelText('Rename preset');
    expect(input).toHaveValue('Smoke');
    await userEvent.type(input, ' tests');
    await userEvent.click(screen.getByText('Save'));
    expect(h.onRename).toHaveBeenCalledWith('p1', 'Smoke tests');

    await userEvent.click(screen.getByText('Delete'));
    expect(screen.getByText('Delete the preset "Smoke"?')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Delete'));
    expect(h.onDelete).toHaveBeenCalledWith('p1');
  });

  it('cancels with Escape and says when there are no presets', async () => {
    const h = setup(null, []);
    expect(screen.getByLabelText('Preset')).toBeDisabled();
    expect(screen.getByText('No presets yet')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Save as…'));
    await userEvent.type(screen.getByLabelText('New preset'), 'X{Escape}');
    expect(h.onSaveNew).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Preset')).toBeInTheDocument();
  });
});
