// @vitest-environment jsdom

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { CollectionItem, RequestResponse } from '../types';

const dispatch = vi.fn();
let ai: Record<string, unknown>;
vi.mock('../store', () => ({ useApp: () => ({ state: { ai: { settings: ai }, environments: [{ _id: 'e', name: 'E', values: [{ key: 'tok', value: 'SECRET-TOKEN-1234', enabled: true, secret: true }] }], globalVariables: {}, globalVariableMeta: {} }, dispatch }) }));
const aiSuggest = vi.fn();
vi.mock('../api', () => ({
  aiSuggestAssertionsDeclarative: (...a: unknown[]) => aiSuggest(...a),
  toAiApiError: (e: unknown) => ({ code: 'X', message: e instanceof Error ? e.message : 'failed' }),
}));

import AssertionsTab from './AssertionsTab';

const item = (assertions?: unknown[]): CollectionItem => ({
  id: 'r1', name: 'Get user', request: { method: 'GET', url: { raw: 'http://x' } }, ...(assertions ? { apilix: { assertions } } : {}),
} as CollectionItem);
const response = (extra: Record<string, unknown> = {}): RequestResponse => ({
  status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, body: '{"id":"abc","n":1}',
  size: 10, responseTime: 40, testResults: [], error: null, ...extra,
} as unknown as RequestResponse);

const on = { enabled: true, consentGiven: true, provider: 'anthropic', baseUrl: '', sendResponseBodies: true, features: { assertSuggest: true } };
const result = (suggestions: unknown[], extra: Record<string, unknown> = {}) => ({ format: 'declarative', suggestions, discarded: [], discardedCount: 0, truncated: false, shapeOnly: false, ...extra });
const sug = (id: string, title: string, assertion: unknown, extra: Record<string, unknown> = {}) => ({ id, title, kind: 'schema', confidence: 'high', assertion, executed: true, ...extra });
const saved = () => dispatch.mock.calls.filter(c => c[0].type === 'SET_ITEM_ASSERTIONS').at(-1)![0].payload.assertions;

beforeEach(() => { dispatch.mockReset(); aiSuggest.mockReset(); ai = { ...on }; });
afterEach(() => cleanup());

describe('Suggest with AI (assertions, no code)', () => {
  it('is absent when AI is off, and explains how to turn the feature on when it is not', () => {
    ai = { ...on, enabled: false };
    const { unmount } = render(<AssertionsTab collectionId="c1" item={item()} response={response()} />);
    expect(screen.queryByTestId('assertions-ai')).toBeNull();
    unmount();
    ai = { ...on, features: { assertSuggest: false } };
    render(<AssertionsTab collectionId="c1" item={item()} response={response()} />);
    expect(screen.getByText(/Turn on/)).toBeInTheDocument();
    expect(screen.queryByText('Suggest with AI')).toBeNull();
  });

  it('sends nothing before the click, says where the data goes, and needs a response', () => {
    const { unmount } = render(<AssertionsTab collectionId="c1" item={item()} response={null} />);
    expect(aiSuggest).not.toHaveBeenCalled();
    expect(screen.getByText('Suggest with AI')).toBeDisabled();
    unmount();
    render(<AssertionsTab collectionId="c1" item={item()} response={response()} />);
    expect(screen.getByText(/Sends this request and a truncated copy of the response to Anthropic/)).toBeInTheDocument();
    expect(screen.getByText('Suggest with AI')).not.toBeDisabled();
    expect(aiSuggest).not.toHaveBeenCalled();
  });

  it('asks in the declarative format with the existing assertions and the secret values, then adds what is ticked', async () => {
    aiSuggest.mockResolvedValue(result([
      sug('a1', 'Id is text', { type: 'json', op: 'type', path: 'id', value: 'string' }),
      sug('a2', 'Fast', { type: 'time', op: 'lt', value: '2000' }, { kind: 'timing', volatile: true }),
      sug('a3', 'Already there', { type: 'status', op: 'equals', value: '200' }),
      sug('a4', 'Medium', { type: 'json', op: 'exists', path: 'n' }, { confidence: 'medium' }),
    ]));
    render(<AssertionsTab collectionId="c1" item={item([{ type: 'status', op: 'equals', value: '200' }])} response={response()} />);
    fireEvent.click(screen.getByText('Suggest with AI'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('4 suggestions kept'));
    const [payload] = aiSuggest.mock.calls[0];
    expect(payload.existingAssertions).toEqual(['Status is 200']);
    expect(payload.secretValues).toContain('SECRET-TOKEN-1234');
    expect(payload.response.status).toBe(200);
    // ticked by default: stable and high confidence; the rest is the user's call; what exists is disabled
    expect(screen.getByRole('checkbox', { name: 'Id is text' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Fast' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Medium' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Already there' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Fast' }));
    fireEvent.click(screen.getByText(/^Add \d+ assertion/));
    expect(saved()).toEqual([
      { type: 'status', op: 'equals', value: '200' },
      { type: 'json', op: 'type', path: 'id', value: 'string' },
      { type: 'time', op: 'lt', value: '2000' },
    ]);
    expect(screen.getByText(/2 assertions added from the AI suggestions/)).toBeInTheDocument();
    // the suggestions are gone once added; the assertions are rows of the editor
    expect(screen.queryByText('Id is text')).toBeNull();
    expect(screen.getAllByLabelText('Check')).toHaveLength(3);
  });

  it('shows a failure, drops hostile model text, and ignores an assertion that is not valid', async () => {
    aiSuggest.mockResolvedValueOnce(result([
      sug('a1', 'Nice ![x](http://evil.test/p.png)', { type: 'status', op: 'class', value: '2xx' }),
      sug('a2', 'Not valid', { type: 'script', op: 'x', value: 'apx.test()' }),
    ], { discardedCount: 2, truncated: true }));
    render(<AssertionsTab collectionId="c1" item={item()} response={response()} />);
    fireEvent.click(screen.getByText('Suggest with AI'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('1 suggestion kept, 2 dropped because they failed on this response. The response was truncated before sending'));
    expect(screen.queryByText(/evil\.test/)).toBeNull();
    expect(screen.queryByText('Not valid')).toBeNull();
    aiSuggest.mockRejectedValueOnce(new Error('The provider said <script>no</script>'));
    fireEvent.click(screen.getByText('Ask again'));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert').innerHTML).not.toContain('<script>');
    expect(dispatch.mock.calls.some(c => c[0].type === 'AI_REQUEST_FAIL')).toBe(true);
  });

  it('a cancelled request shows nothing, and an answer that arrives after it is ignored', async () => {
    let finish: (v: unknown) => void = () => {};
    aiSuggest.mockImplementation(() => new Promise(r => { finish = r; }));
    render(<AssertionsTab collectionId="c1" item={item()} response={response()} />);
    fireEvent.click(screen.getByText('Suggest with AI'));
    expect(screen.getByText('Asking the model…')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Cancel'));
    finish(result([sug('a1', 'Late', { type: 'status', op: 'class', value: '2xx' })]));
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByText('Late')).toBeNull();
    expect(screen.getByText('Suggest with AI')).toBeInTheDocument();
  });

  it('says the structure only is sent when the response bodies are not', () => {
    ai = { ...on, sendResponseBodies: false };
    render(<AssertionsTab collectionId="c1" item={item()} response={response()} />);
    expect(screen.getByText(/only the structure of the response \(types, no values\)/)).toBeInTheDocument();
  });
});
