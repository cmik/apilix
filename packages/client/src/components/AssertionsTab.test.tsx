// @vitest-environment jsdom

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { CollectionItem, RequestResponse } from '../types';

const dispatch = vi.fn();
vi.mock('../store', () => ({ useApp: () => ({ state: { ai: { settings: { enabled: false } }, environments: [], globalVariables: {}, globalVariableMeta: {} }, dispatch }) }));

import AssertionsTab from './AssertionsTab';

const item = (assertions?: unknown[]): CollectionItem => ({
  id: 'r1', name: 'Get user', request: { method: 'GET', url: { raw: 'http://x' } }, ...(assertions ? { apilix: { assertions } } : {}),
} as CollectionItem);
const response = (extra: Record<string, unknown> = {}): RequestResponse => ({
  status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, body: '{"id":"f47ac10b-58cc-4372-a567-0e02b2c3d479","n":1}',
  size: 10, responseTime: 40, testResults: [], error: null, ...extra,
} as unknown as RequestResponse);

const lastSaved = () => dispatch.mock.calls.at(-1)![0].payload.assertions;

beforeEach(() => dispatch.mockReset());
afterEach(() => cleanup());

describe('AssertionsTab', () => {
  it('shows the saved assertions and says so when there are none', () => {
    const { unmount } = render(<AssertionsTab collectionId="c1" item={item()} response={null} />);
    expect(screen.getByText('No assertion yet.')).toBeInTheDocument();
    unmount();
    render(<AssertionsTab collectionId="c1" item={item([{ type: 'status', op: 'class', value: '2xx' }, { type: 'header', op: 'exists', name: 'etag' }])} response={null} />);
    expect(screen.getAllByLabelText('Check')).toHaveLength(2);
    expect(screen.getByLabelText('Header name')).toHaveValue('etag');
  });

  it('adds a complete assertion at once and saves it on the request', () => {
    render(<AssertionsTab collectionId="c1" item={item()} response={null} />);
    fireEvent.change(screen.getByLabelText('Add an assertion'), { target: { value: 'status' } });
    expect(dispatch).toHaveBeenCalledWith({ type: 'SET_ITEM_ASSERTIONS', payload: { collectionId: 'c1', itemId: 'r1', assertions: [{ type: 'status', op: 'class', value: '2xx' }] } });
  });

  it('keeps an incomplete row on screen with the reason, and saves it only once it is valid', () => {
    render(<AssertionsTab collectionId="c1" item={item()} response={null} />);
    fireEvent.change(screen.getByLabelText('Add an assertion'), { target: { value: 'json' } });
    expect(lastSaved()).toEqual([]); // nothing valid yet
    expect(screen.getByRole('alert')).toHaveTextContent(/Give the path/);
    fireEvent.change(screen.getByLabelText('JSON path'), { target: { value: 'data..x' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/not valid/);
    expect(lastSaved()).toEqual([]);
    fireEvent.change(screen.getByLabelText('JSON path'), { target: { value: 'data.id' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(lastSaved()).toEqual([{ type: 'json', op: 'exists', path: 'data.id' }]);
    fireEvent.change(screen.getByLabelText('Condition'), { target: { value: 'equals' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/expected value/);
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: '{{id}}' } });
    expect(lastSaved()).toEqual([{ type: 'json', op: 'equals', path: 'data.id', value: '{{id}}' }]);
  });

  it('does not save a status check without its code when the condition changes', () => {
    render(<AssertionsTab collectionId="c1" item={item([{ type: 'status', op: 'class', value: '2xx' }])} response={null} />);
    fireEvent.change(screen.getByLabelText('Condition'), { target: { value: 'equals' } });
    expect(lastSaved()).toEqual([]);
    expect(screen.getByRole('alert')).toHaveTextContent(/expected value/);
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: '404' } });
    expect(lastSaved()).toEqual([{ type: 'status', op: 'equals', value: '404' }]);
    fireEvent.change(screen.getByLabelText('Condition'), { target: { value: 'in' } });
    expect(lastSaved()).toEqual([{ type: 'status', op: 'in', value: '404' }]); // the store cleans it into [404]
  });

  it('uses a list for types, formats and status classes, and no value for exists', () => {
    render(<AssertionsTab collectionId="c1" item={item([{ type: 'json', op: 'exists', path: 'a' }])} response={null} />);
    expect(screen.queryByLabelText('Value')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Condition'), { target: { value: 'type' } });
    expect(screen.getByLabelText('Value').tagName).toBe('SELECT');
    expect(lastSaved()).toEqual([{ type: 'json', op: 'type', path: 'a', value: 'string' }]);
    fireEvent.change(screen.getByLabelText('Condition'), { target: { value: 'format' } });
    expect(lastSaved()).toEqual([{ type: 'json', op: 'format', path: 'a', value: 'uuid' }]);
    fireEvent.change(screen.getByLabelText('Condition'), { target: { value: 'exists' } });
    expect(lastSaved()).toEqual([{ type: 'json', op: 'exists', path: 'a' }]);
  });

  it('turns an assertion off and removes it', () => {
    render(<AssertionsTab collectionId="c1" item={item([{ type: 'status', op: 'equals', value: '200' }])} response={null} />);
    fireEvent.click(screen.getByLabelText('Enabled'));
    expect(lastSaved()).toEqual([{ type: 'status', op: 'equals', value: '200', enabled: false }]);
    fireEvent.click(screen.getByLabelText('Remove assertion'));
    expect(lastSaved()).toEqual([]);
    expect(screen.getByText('No assertion yet.')).toBeInTheDocument();
  });

  it('shows how each assertion did on the last response', () => {
    const tests = [
      { name: 'Status is 200', passed: true, error: null, assertion: true },
      { name: 'Header etag exists', passed: false, error: 'The header is missing', assertion: true },
    ];
    render(<AssertionsTab collectionId="c1" item={item([{ type: 'status', op: 'equals', value: '200' }, { type: 'header', op: 'exists', name: 'etag' }])} response={response({ testResults: tests })} />);
    expect(screen.getByText('Passed on the last response')).toBeInTheDocument();
    expect(screen.getByText('Failed on the last response: The header is missing')).toBeInTheDocument();
  });

  it('suggests assertions from the last response, once, without copying values', () => {
    render(<AssertionsTab collectionId="c1" item={item()} response={response()} />);
    fireEvent.click(screen.getByText('Suggest from the last response'));
    const saved = lastSaved();
    expect(saved).toContainEqual({ type: 'status', op: 'equals', value: '200' });
    expect(saved).toContainEqual({ type: 'json', op: 'format', path: 'id', value: 'uuid' });
    expect(screen.getByText(/added from the last response/)).toBeInTheDocument();
    const count = saved.length;
    fireEvent.click(screen.getByText('Suggest from the last response'));
    expect(screen.getByText('Nothing new to suggest from this response.')).toBeInTheDocument();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(count).toBeGreaterThan(3);
  });

  it('cannot suggest without a usable response', () => {
    const { unmount } = render(<AssertionsTab collectionId="c1" item={item()} response={null} />);
    expect(screen.getByText('Suggest from the last response')).toBeDisabled();
    unmount();
    render(<AssertionsTab collectionId="c1" item={item()} response={response({ error: 'ECONNREFUSED' })} />);
    expect(screen.getByText('Suggest from the last response')).toBeDisabled();
  });
});
