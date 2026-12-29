// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { AppCollection } from '../types';

const { mockedUseApp } = vi.hoisted(() => ({ mockedUseApp: vi.fn() }));
vi.mock('../store', () => ({ useApp: mockedUseApp, generateId: () => 'gen-id' }));
vi.mock('../utils/useImportFile', () => ({ useImportFile: () => vi.fn() }));

import CollectionTree from './CollectionTree';
import { getAskedRequest, showFlowsUsing } from '../utils/flowUse';

afterEach(() => { cleanup(); showFlowsUsing(null); });

const collection = { _id: 'c', info: { name: 'Shop', schema: '' }, item: [{ id: 'r1', name: 'Login', request: { method: 'GET', url: 'https://x' } }, { id: 'r2', name: 'Other', request: { method: 'GET', url: 'https://x' } }] } as unknown as AppCollection;
function setup() {
  const dispatch = vi.fn();
  const flows = [{ id: 'f', name: 'Checkout', version: 1, edges: [], nodes: [{ id: 'a', type: 'request', x: 0, y: 0, data: { collectionId: 'c', requestId: 'r1' } }] }];
  mockedUseApp.mockReturnValue({
    state: { activeWorkspaceId: 'w', collections: [collection], flows, tabs: [], activeTabId: null, activeRequest: null, response: null, collectionVariables: {}, globalVariables: {}, mockCollections: [], ai: { settings: { enabled: false } } },
    dispatch, getEnvironmentVars: () => ({}), getCollectionVars: () => ({}),
  });
  render(<CollectionTree />);
  return dispatch;
}

const openMenu = (name: string) => { const rows = [...document.querySelectorAll('button')].filter(b => b.textContent?.trim() === '···'); fireEvent.click(rows[name === 'Login' ? 1 : 2]); };

describe('requests used by flows', () => {
  it('the menu of a request leads to the flows that use it', () => {
    const dispatch = setup();
    openMenu('Login');
    fireEvent.click(screen.getByText('Used in 1 flow…'));
    expect(getAskedRequest()).toEqual({ workspaceId: 'w', collectionId: 'c', requestId: 'r1', name: 'Login' });
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_VIEW', payload: 'flows' });
  });

  it('a deletion says which flows it breaks, and says nothing otherwise', () => {
    setup();
    openMenu('Login');
    fireEvent.click(screen.getByText('Delete'));
    expect(screen.getByText(/A flow uses this.*"Checkout"/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    openMenu('Other');
    expect(screen.queryByText(/Used in/)).toBeNull();
    fireEvent.click(screen.getByText('Delete'));
    expect(screen.queryByText(/will not start/)).toBeNull();
  });
});
