// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';

const dispatch = vi.fn();
const toast = { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() };
vi.mock('../store', async () => {
  const actual = await vi.importActual<typeof import('../store')>('../store');
  return { ...actual, useApp: () => ({ state: { activeWorkspaceId: 'ws' }, dispatch }) };
});
vi.mock('../components/Toast', () => ({ useToast: () => toast }));

import { useImportFile } from './useImportFile';
import { getSpecSlot } from './specMemory';

const text = JSON.stringify({
  openapi: '3.0.3',
  info: { title: 'Pets', version: '1' },
  servers: [{ url: 'https://api.example.com' }],
  paths: {
    '/pets': { get: { responses: { '200': { description: 'ok' } } } },
    '/pets/{id}': { get: { responses: { '200': { description: 'ok' } } } },
  },
});

beforeEach(() => { localStorage.clear(); dispatch.mockClear(); });
afterEach(cleanup);

function importedId(): string {
  const call = dispatch.mock.calls.find(c => c[0].type === 'ADD_COLLECTION');
  return call![0].payload._id;
}

describe('importing an OpenAPI specification', () => {
  it('remembers the text, the address and the import options for later updates', async () => {
    const { result } = renderHook(() => useImportFile());
    const ok = await result.current(text, 'openapi.json', 'https://api.example.com/openapi.json', undefined, {
      selectedRequestIds: ['oa:GET:/pets'],
      hostReplacements: [{ from: 'https://api.example.com', to: '{{baseUrl}}' }, { from: ' ', to: 'x' }],
    });
    expect(ok).toBe(true);
    const slot = getSpecSlot('ws', importedId())!;
    expect(slot.current.text).toBe(text);
    expect(slot.current.name).toBe('openapi.json');
    expect(slot.source).toEqual({
      fromImport: true,
      url: 'https://api.example.com/openapi.json',
      hostReplacements: [{ from: 'https://api.example.com', to: '{{baseUrl}}' }],
      selectedRequestIds: ['oa:GET:/pets'],
    });
  });

  it('remembers a file import without an address', async () => {
    const { result } = renderHook(() => useImportFile());
    await result.current(text, 'pets.json');
    const slot = getSpecSlot('ws', importedId())!;
    expect(slot.current.text).toBe(text);
    expect(slot.source).toEqual({ fromImport: true }); // no address: nothing to check, but its first version is the base
  });
});
