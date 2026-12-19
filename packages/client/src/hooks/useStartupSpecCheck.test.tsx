// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import type { AppCollection } from '../types';

const toast = { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() };
const collections = [
  { _id: 'c1', info: { name: 'Shop' }, item: [] },
  { _id: 'c2', info: { name: 'Silent' }, item: [] },
] as unknown as AppCollection[];
vi.mock('../store', () => ({ useApp: () => ({ state: { activeWorkspaceId: 'ws', collections } }) }));
vi.mock('../components/Toast', () => ({ useToast: () => toast }));

import { useStartupSpecCheck } from './useStartupSpecCheck';
import { rememberSpec, setSpecSource } from '../utils/specMemory';

const spec = (paths: string[]) => JSON.stringify({
  openapi: '3.0.3', info: { title: 'T', version: '1' },
  paths: Object.fromEntries(paths.map(p => [p, { get: { responses: { '200': { description: 'ok' } } } }])),
});
function Probe() { useStartupSpecCheck(); return null; }

beforeEach(() => { localStorage.clear(); Object.values(toast).forEach(f => f.mockClear()); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('useStartupSpecCheck', () => {
  it('looks only at collections that asked for it, once, and announces a change', async () => {
    rememberSpec('ws', 'c1', { name: 'a', text: spec(['/a']) });
    setSpecSource('ws', 'c1', { url: 'https://a.test/one.json', checkOnStart: true });
    rememberSpec('ws', 'c2', { name: 'b', text: spec(['/a']) });
    setSpecSource('ws', 'c2', { url: 'https://a.test/two.json' });
    const fetchMock = vi.fn(async () => new Response(spec(['/a', '/b'])));
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(<Probe />);
    await waitFor(() => expect(toast.info).toHaveBeenCalledTimes(1));
    expect(toast.info.mock.calls[0][0]).toContain('"Shop"');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    rerender(<Probe />);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('says nothing when the source is unchanged or unreachable', async () => {
    rememberSpec('ws', 'c1', { name: 'a', text: spec(['/a']) });
    setSpecSource('ws', 'c1', { url: 'https://a.test/one.json', checkOnStart: true });
    const fetchMock = vi.fn(async () => new Response(spec(['/a'])));
    vi.stubGlobal('fetch', fetchMock);
    render(<Probe />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise(r => setTimeout(r, 20));
    expect(toast.info).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
