// @vitest-environment jsdom
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import UpdateNotice from './UpdateNotice';
import { useUpdateCheck } from '../utils/useUpdateCheck';

const dispatch = vi.fn();
let settings: { skippedVersion?: string } = {};
vi.mock('../store', () => ({ useApp: () => ({ state: { settings }, dispatch }) }));

const published = (tag: string) => vi.fn(async () => new Response(JSON.stringify({ tag_name: tag })));
beforeEach(() => { settings = {}; dispatch.mockClear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('UpdateNotice', () => {
  it('shows nothing without a newer version, and closes for this session', () => {
    const { rerender } = render(<UpdateNotice latest={null} />);
    expect(screen.queryByRole('status')).toBeNull();
    rerender(<UpdateNotice latest="1.0.0-beta.40" />);
    expect(screen.getByRole('status').textContent).toContain('1.0.0-beta.40');
    fireEvent.click(screen.getByLabelText('Close'));
    expect(screen.queryByRole('status')).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('skips a version until a newer one', () => {
    const { rerender } = render(<UpdateNotice latest="1.0.0-beta.40" />);
    fireEvent.click(screen.getByText('Skip this version'));
    expect(dispatch).toHaveBeenCalledWith({ type: 'UPDATE_SETTINGS', payload: { skippedVersion: '1.0.0-beta.40' } });
    settings = { skippedVersion: '1.0.0-beta.40' };
    rerender(<UpdateNotice latest="1.0.0-beta.40" />);
    expect(screen.queryByRole('status')).toBeNull();
    rerender(<UpdateNotice latest="1.0.0-beta.41" />);
    expect(screen.queryByRole('status')).not.toBeNull();
  });
});

describe('useUpdateCheck', () => {
  it('gives the newer version', async () => {
    vi.stubGlobal('fetch', published('v1.0.0-beta.40'));
    const { result } = renderHook(() => useUpdateCheck(true, '1.0.0-beta.39'), { wrapper: StrictMode });
    await waitFor(() => expect(result.current).toBe('1.0.0-beta.40'));
  });

  it('gives nothing when up to date', async () => {
    const f = published('v1.0.0-beta.39'); vi.stubGlobal('fetch', f);
    const { result } = renderHook(() => useUpdateCheck(true, '1.0.0-beta.39'));
    await waitFor(() => expect(f).toHaveBeenCalled());
    await new Promise(r => setTimeout(r, 20));
    expect(result.current).toBeNull();
  });

  it('does not call GitHub when off or in the web version, and forgets the result when turned off', async () => {
    const f = published('v1.0.0-beta.40'); vi.stubGlobal('fetch', f);
    renderHook(() => useUpdateCheck(false, '1.0.0-beta.39'));
    vi.stubEnv('VITE_APILIX_LIGHT', '1');
    renderHook(() => useUpdateCheck(true, '1.0.0-beta.39'));
    expect(f).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
    const { result, rerender } = renderHook(({ on }) => useUpdateCheck(on, '1.0.0-beta.39'), { initialProps: { on: true } });
    await waitFor(() => expect(result.current).toBe('1.0.0-beta.40'));
    rerender({ on: false });
    expect(result.current).toBeNull();
  });
});
