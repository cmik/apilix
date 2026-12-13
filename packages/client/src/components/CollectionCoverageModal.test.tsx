// @vitest-environment jsdom

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { AppCollection } from '../types';

const dispatch = vi.fn();
const toast = { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() };

vi.mock('../store', () => ({
  useApp: () => ({ state: { recentRuns: [], savedRuns: [] }, dispatch }),
}));
vi.mock('./Toast', () => ({ useToast: () => toast }));

import CollectionCoverageModal from './CollectionCoverageModal';

(globalThis as unknown as { __APP_VERSION__: string }).__APP_VERSION__ = 'test';

const spec = `openapi: 3.0.3
paths:
  /users:
    get: { responses: { '200': { description: ok } } }
    post: { summary: Create user, responses: { '201': { description: created } } }
`;
const collection = {
  _id: 'c1',
  info: { name: 'Shop' },
  item: [{ id: 'r1', name: 'List', request: { method: 'GET', url: { raw: '/users' } } }],
} as unknown as AppCollection;

beforeEach(() => { localStorage.clear(); dispatch.mockClear(); toast.success.mockClear(); toast.error.mockClear(); });
afterEach(() => cleanup());

const paste = (text: string) => fireEvent.change(screen.getByLabelText('Specification text'), { target: { value: text } });

describe('CollectionCoverageModal', () => {
  it('shows the coverage and the operations that are missing', () => {
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    paste(spec);
    expect(screen.getByText('50%')).toBeInTheDocument();
    expect(screen.getByText('1/2 operations covered')).toBeInTheDocument();
    expect(screen.getByText('POST')).toBeInTheDocument();
    expect(screen.queryByText('GET')).not.toBeInTheDocument(); // only "Not covered" by default
    fireEvent.click(screen.getByText('All'));
    expect(screen.getByText('GET')).toBeInTheDocument();
  });

  it('reports an unreadable specification instead of crashing', () => {
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    paste('{ nope');
    expect(screen.getByRole('alert')).toHaveTextContent(/neither valid JSON nor valid YAML/);
    paste('foo: bar');
    expect(screen.getByRole('alert')).toHaveTextContent(/Not a recognised OpenAPI/);
  });

  it('adds the missing request to the collection', () => {
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    paste(spec);
    fireEvent.click(screen.getByLabelText('Create the request for POST /users'));
    expect(dispatch).toHaveBeenCalledTimes(1);
    const action = dispatch.mock.calls[0][0];
    expect(action.type).toBe('UPDATE_COLLECTION');
    expect(action.payload.item).toHaveLength(2);
    expect(action.payload.item[1].request.method).toBe('POST');
    expect(toast.success).toHaveBeenCalled();
  });

  it('does not offer to create a request for TRACE, which the importer cannot build', () => {
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    paste('openapi: 3.0.3\npaths:\n  /ping:\n    trace: { responses: { "200": {} } }\n');
    expect(screen.getByText('TRACE')).toBeInTheDocument();
    expect(screen.queryByLabelText(/Create the request for TRACE/)).not.toBeInTheDocument();
  });

  it('says so when everything is covered', () => {
    render(<CollectionCoverageModal collection={collection} onClose={() => {}} />);
    paste('openapi: 3.0.3\npaths:\n  /users:\n    get: { responses: { "200": {} } }\n');
    expect(screen.getByText('Every operation is covered.')).toBeInTheDocument();
  });
});
