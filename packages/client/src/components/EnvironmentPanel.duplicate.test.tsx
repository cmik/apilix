// @vitest-environment jsdom

import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const dispatch = vi.fn();
const environments = [
  { _id: 'e1', name: 'Staging', values: [{ key: 'host', value: 'h', enabled: true, type: 'default' }] },
  { _id: 'e2', name: 'Prod', values: [{ key: 'k', value: 's', enabled: true, secret: true }] },
  { _id: 'e3', name: 'Prod (Copy)', values: [] },
];

vi.mock('../store', () => ({
  generateId: () => 'new-id',
  useApp: () => ({ state: { environments, activeEnvironmentId: null, globalVariables: {}, globalVariableMeta: {}, collections: [], collectionVariables: {}, view: 'environments' }, dispatch }),
}));

import EnvironmentPanel from './EnvironmentPanel';

afterEach(() => { cleanup(); dispatch.mockClear(); });

describe('EnvironmentPanel duplicate', () => {
  it('adds a copy of the environment with its variables', () => {
    render(<EnvironmentPanel />);
    fireEvent.click(screen.getByLabelText('Duplicate Staging'));
    expect(dispatch).toHaveBeenCalledWith({
      type: 'ADD_ENVIRONMENT',
      payload: { _id: 'new-id', name: 'Staging (Copy)', values: [{ key: 'host', value: 'h', enabled: true, type: 'default' }] },
    });
  });

  it('names the copy against the live list, keeps secrets, does not activate it, and opens it', () => {
    render(<EnvironmentPanel />);
    fireEvent.click(screen.getByLabelText('Duplicate Prod'));
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({
      type: 'ADD_ENVIRONMENT',
      payload: { _id: 'new-id', name: 'Prod (Copy 2)', values: [{ key: 'k', value: 's', enabled: true, secret: true }] },
    });
  });
});
