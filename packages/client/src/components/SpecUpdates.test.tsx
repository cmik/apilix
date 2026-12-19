// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { AppCollection } from '../types';

const dispatch = vi.fn();
const toast = { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() };
vi.mock('../store', () => ({ useApp: () => ({ state: { activeWorkspaceId: 'ws', collections: [] }, dispatch }) }));
vi.mock('./Toast', () => ({ useToast: () => toast }));

import SpecUpdates from './SpecUpdates';
import { getSpecSlot, rememberSpec, setPendingSpec, setSpecSource } from '../utils/specMemory';

(globalThis as unknown as { __APP_VERSION__: string }).__APP_VERSION__ = 'test';

const spec = (paths: string[]) => JSON.stringify({
  openapi: '3.0.3', info: { title: 'T', version: '1' },
  paths: Object.fromEntries(paths.map(p => [p, { get: { responses: { '200': { description: 'ok' } } } }])),
});
const collection = { _id: 'c1', info: { name: 'Shop' }, item: [{ id: 'r1', name: 'List', request: { method: 'GET', url: { raw: '/a' } } }] } as unknown as AppCollection;

beforeEach(() => { localStorage.clear(); dispatch.mockClear(); Object.values(toast).forEach(f => f.mockClear()); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function renderPanel() {
  return render(<SpecUpdates collection={collection} workspaceId="ws" slot={getSpecSlot('ws', 'c1')} />);
}

describe('SpecUpdates', () => {
  it('asks for a specification first when none is remembered', () => {
    renderPanel();
    expect(screen.getByText(/Load or import an OpenAPI specification first/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Check for updates/ })).toBeNull();
  });

  it('keeps the address and refuses a non-http one', () => {
    rememberSpec('ws', 'c1', { name: 'api', text: spec(['/a']) });
    renderPanel();
    const input = screen.getByLabelText('Source address');
    fireEvent.change(input, { target: { value: 'ftp://x/y' } });
    fireEvent.blur(input);
    expect(screen.getByRole('alert')).toHaveTextContent('http:// or https://');
    expect(getSpecSlot('ws', 'c1')?.source).toBeUndefined();
    fireEvent.change(input, { target: { value: 'https://a.test/openapi.json' } });
    fireEvent.blur(input);
    expect(getSpecSlot('ws', 'c1')?.source?.url).toBe('https://a.test/openapi.json');
  });

  it('checks the source, reports a newer version and leaves the current one alone', async () => {
    rememberSpec('ws', 'c1', { name: 'api', text: spec(['/a']) });
    setSpecSource('ws', 'c1', { url: 'https://a.test/openapi.json' });
    const newer = spec(['/a', '/b']);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(newer)));
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await waitFor(() => expect(getSpecSlot('ws', 'c1')?.pending?.text).toBe(newer));
    expect(getSpecSlot('ws', 'c1')?.current.text).toBe(spec(['/a']));
  });

  it('shows the pending version with its changes, on demand', () => {
    rememberSpec('ws', 'c1', { name: 'api', text: spec(['/a']) });
    setSpecSource('ws', 'c1', { url: 'https://a.test/openapi.json' });
    setPendingSpec('ws', 'c1', { name: 'api', text: spec(['/a', '/b']) });
    renderPanel();
    expect(screen.getByRole('status')).toHaveTextContent('1 new');
    expect(screen.getByRole('status')).toHaveTextContent('Your existing requests have not been changed yet');
    fireEvent.click(screen.getByRole('button', { name: 'Show the changes' }));
    expect(screen.getByRole('button', { name: 'Hide the changes' })).toBeInTheDocument();
  });

  it('tells when the source could not be read', async () => {
    rememberSpec('ws', 'c1', { name: 'api', text: spec(['/a']) });
    setSpecSource('ws', 'c1', { url: 'https://a.test/openapi.json' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 503 })));
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(await screen.findByText(/Could not check: HTTP 503/)).toBeInTheDocument();
  });

  it('stores the "check at startup" choice', () => {
    rememberSpec('ws', 'c1', { name: 'api', text: spec(['/a']) });
    setSpecSource('ws', 'c1', { url: 'https://a.test/openapi.json' });
    renderPanel();
    fireEvent.click(screen.getByLabelText('Check when the app starts'));
    expect(getSpecSlot('ws', 'c1')?.source?.checkOnStart).toBe(true);
  });

  it('lets the startup box be ticked right after typing an address', () => {
    rememberSpec('ws', 'c1', { name: 'api', text: spec(['/a']) });
    renderPanel();
    fireEvent.change(screen.getByLabelText('Source address'), { target: { value: 'https://a.test/openapi.json' } });
    fireEvent.click(screen.getByLabelText('Check when the app starts'));
    expect(getSpecSlot('ws', 'c1')?.source).toMatchObject({ url: 'https://a.test/openapi.json', checkOnStart: true });
  });

  it('drops a newer version found at the old address when the address changes', () => {
    rememberSpec('ws', 'c1', { name: 'api', text: spec(['/a']) });
    setSpecSource('ws', 'c1', { url: 'https://old.test/openapi.json' });
    setPendingSpec('ws', 'c1', { name: 'api', text: spec(['/a', '/b']) });
    renderPanel();
    const input = screen.getByLabelText('Source address');
    fireEvent.change(input, { target: { value: 'https://new.test/openapi.json' } });
    fireEvent.blur(input);
    expect(getSpecSlot('ws', 'c1')?.pending).toBeUndefined();
  });

  it('adds the chosen new operations and nothing else', () => {
    rememberSpec('ws', 'c1', { name: 'api', text: spec(['/a']) });
    setSpecSource('ws', 'c1', { url: 'https://a.test/openapi.json', fromImport: true });
    setPendingSpec('ws', 'c1', { name: 'api', text: spec(['/a', '/b', '/c']) });
    renderPanel();
    expect(screen.getByLabelText('New operations')).toHaveTextContent('/b');
    fireEvent.click(screen.getByRole('checkbox', { name: /\/c/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add only the new requests' }));
    expect(dispatch).toHaveBeenCalledTimes(1);
    const next = dispatch.mock.calls[0][0].payload as AppCollection;
    expect(dispatch.mock.calls[0][0].type).toBe('UPDATE_COLLECTION');
    expect(next.item).toHaveLength(2);
    expect(next.item[0]).toEqual(collection.item[0]);
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('1 request added'));
  });

  it('offers nothing to add when the newer version only changes existing operations', () => {
    rememberSpec('ws', 'c1', { name: 'api', text: spec(['/a', '/b']) });
    setSpecSource('ws', 'c1', { url: 'https://a.test/openapi.json' });
    setPendingSpec('ws', 'c1', { name: 'api', text: spec(['/a']) });
    renderPanel();
    expect(screen.queryByLabelText('New operations')).toBeNull();
  });
});
