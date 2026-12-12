// @vitest-environment jsdom

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const dispatch = vi.fn();
let settings: Record<string, unknown> = {};
vi.mock('../store', () => ({ useApp: () => ({ state: { settings }, dispatch }) }));
vi.mock('../api', () => ({ API_BASE: '/api' }));

import SettingsModal from './SettingsModal';

afterEach(() => { cleanup(); dispatch.mockClear(); vi.unstubAllGlobals(); });

describe('SettingsModal: runner history', () => {
  it('shows the web default (simple) and dispatches the chosen mode', () => {
    settings = {};
    render(<SettingsModal onClose={() => {}} initialTab="appearance" />);
    const select = screen.getByLabelText('Runs used to find unstable requests') as HTMLSelectElement;
    expect(select.value).toBe('simple');
    expect(screen.getByText(/Simple on the web/)).toBeInTheDocument();
    fireEvent.change(select, { target: { value: 'full' } });
    expect(dispatch).toHaveBeenCalledWith({ type: 'UPDATE_SETTINGS', payload: { runHistoryMode: 'full' } });
  });

  it('shows the desktop default (complete)', () => {
    vi.stubGlobal('window', Object.assign(window, { electronAPI: {} }));
    settings = {};
    render(<SettingsModal onClose={() => {}} initialTab="appearance" />);
    expect((screen.getByLabelText('Runs used to find unstable requests') as HTMLSelectElement).value).toBe('full');
    expect(screen.getByText(/Complete on the desktop app/)).toBeInTheDocument();
  });

  it('reflects a saved choice over the default', () => {
    settings = { runHistoryMode: 'full' };
    render(<SettingsModal onClose={() => {}} initialTab="appearance" />);
    expect((screen.getByLabelText('Runs used to find unstable requests') as HTMLSelectElement).value).toBe('full');
  });
});
