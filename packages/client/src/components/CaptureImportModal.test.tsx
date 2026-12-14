// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, within, cleanup } from '@testing-library/react';
import CaptureImportModal from './CaptureImportModal';
import type { CaptureEntry } from '../types';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop';
const entries: CaptureEntry[] = [
  { id: 'a', timestamp: 1, method: 'POST', url: 'https://api.shop.com/login', requestHeaders: {}, state: 'complete', selected: true, status: 200, responseBody: JSON.stringify({ access_token: JWT }), duration: 50 },
  { id: 'b', timestamp: 2, method: 'GET', url: 'https://api.shop.com/me', requestHeaders: { Authorization: `Bearer ${JWT}` }, state: 'complete', selected: true, status: 200, responseBody: '{"id":1}', duration: 40 },
];

function setup() {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(<CaptureImportModal entries={entries} collections={[{ _id: 'c1', info: { name: 'Col', schema: '' }, item: [] }]} environments={[]} activeEnvironmentId={null} initialTarget="" onCancel={onCancel} onConfirm={onConfirm} />);
  return { onConfirm, onCancel };
}

afterEach(cleanup);

describe('CaptureImportModal', () => {
  it('proposes the detected values, masks secrets, and offers capture for a returned token', () => {
    setup();
    const rows = screen.getAllByTestId('capture-candidate');
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(JWT)).toBeNull();
    const tokenRow = rows.find(r => r.textContent?.includes('JWT'))!;
    expect((within(tokenRow).getByRole('combobox') as HTMLSelectElement).value).toBe('capture');
    fireEvent.click(screen.getByText('Show secrets'));
    expect(screen.getByText(`${JWT.slice(0, 40)}…`)).toBeTruthy();
  });

  it('sends the edited choice, with the optional extras', () => {
    const { onConfirm } = setup();
    const inputs = screen.getAllByLabelText(/Variable name for/) as HTMLInputElement[];
    fireEvent.change(inputs[inputs.length - 1], { target: { value: 'authToken' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Add assertions/i }));
    fireEvent.click(screen.getByRole('button', { name: /Import 2 requests/ }));
    const choice = onConfirm.mock.calls[0][0];
    expect(choice.assertions).toBe(true);
    expect(choice.schemas).toBe(false);
    expect(choice.candidates.some((c: { name: string }) => c.name === 'authToken')).toBe(true);
    expect(choice.environmentId).toBe('new');
  });

  it('blocks an invalid or duplicate name', () => {
    setup();
    const inputs = screen.getAllByLabelText(/Variable name for/) as HTMLInputElement[];
    fireEvent.change(inputs[0], { target: { value: 'bad name' } });
    expect((screen.getByRole('button', { name: /Import 2 requests/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(inputs[0], { target: { value: inputs[1].value } });
    expect((screen.getByRole('button', { name: /Import 2 requests/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('adds a value by hand and closes on Escape', () => {
    const { onCancel } = setup();
    fireEvent.change(screen.getByLabelText('Value to add'), { target: { value: 'api.shop.com' } });
    fireEvent.change(screen.getByLabelText('Name of the value to add'), { target: { value: 'domain' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getAllByLabelText(/Variable name for/).some(i => (i as HTMLInputElement).value === 'domain')).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalled();
  });
});
