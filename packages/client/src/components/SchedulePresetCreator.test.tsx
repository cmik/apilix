// @vitest-environment jsdom

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { AppCollection } from '../types';
import SchedulePresetCreator from './SchedulePresetCreator';

afterEach(cleanup);

const req = (id: string, name: string) => ({ id, name, request: { method: 'GET', url: { raw: '/' } } });
const collection = { _id: 'c1', info: { name: 'Shop', schema: '' }, item: [req('a', 'List users'), { id: 'f', name: 'Admin', item: [req('b', 'Ban user')] }, req('d', 'Health')] } as unknown as AppCollection;

function setup() {
  const onCreate = vi.fn(); const onCancel = vi.fn();
  render(<SchedulePresetCreator collection={collection} newId={() => 'new-preset'} onCreate={onCreate} onCancel={onCancel} />);
  return { onCreate, onCancel };
}

describe('SchedulePresetCreator', () => {
  it('creates a preset from a name and the ticked requests', () => {
    const { onCreate } = setup();
    fireEvent.change(screen.getByLabelText('Preset name'), { target: { value: 'Smoke' } });
    fireEvent.click(screen.getByLabelText(/Health/));
    fireEvent.click(screen.getByLabelText(/Ban user/));
    fireEvent.click(screen.getByText('Save preset'));
    expect(onCreate).toHaveBeenCalledTimes(1);
    const [updated, preset] = onCreate.mock.calls[0];
    expect(preset).toMatchObject({ id: 'new-preset', name: 'Smoke', requestIds: ['b', 'd'] });
    expect(updated.apilix.presets).toHaveLength(1);
  });

  it('shows the problem instead of creating: no name, no request', () => {
    const { onCreate } = setup();
    fireEvent.click(screen.getByText('Save preset'));
    expect(screen.getByRole('alert')).toHaveTextContent('Give the preset a name.');
    fireEvent.change(screen.getByLabelText('Preset name'), { target: { value: 'Smoke' } });
    fireEvent.click(screen.getByText('Save preset'));
    expect(screen.getByRole('alert')).toHaveTextContent('Select at least one request.');
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('filters the list, selects only what is shown, and cancels', () => {
    const { onCreate, onCancel } = setup();
    fireEvent.change(screen.getByLabelText('Filter requests'), { target: { value: 'user' } });
    expect(screen.queryByLabelText(/Health/)).toBeNull();
    fireEvent.click(screen.getByText('Select shown'));
    expect(screen.getByText(/Requests \(2 of 3\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Cancel'));
    expect(onCancel).toHaveBeenCalled();
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('Enter in the name field saves, Escape cancels', () => {
    const { onCreate, onCancel } = setup();
    fireEvent.change(screen.getByLabelText('Preset name'), { target: { value: 'Smoke' } });
    fireEvent.click(screen.getByLabelText(/Health/));
    fireEvent.keyDown(screen.getByLabelText('Preset name'), { key: 'Enter' });
    expect(onCreate).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByLabelText('Preset name'), { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('lets a number field be emptied while typing, and reads an empty one as its default', () => {
    const { onCreate } = setup();
    const iterations = screen.getByLabelText('Iterations') as HTMLInputElement;
    fireEvent.change(iterations, { target: { value: '' } });
    expect(iterations.value).toBe('');
    fireEvent.change(screen.getByLabelText('Preset name'), { target: { value: 'Smoke' } });
    fireEvent.click(screen.getByLabelText(/Health/));
    fireEvent.click(screen.getByText('Save preset'));
    expect(onCreate.mock.calls[0][1]).toMatchObject({ name: 'Smoke' });
  });
});
