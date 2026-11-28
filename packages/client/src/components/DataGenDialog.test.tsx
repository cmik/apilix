// @vitest-environment jsdom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { DEFAULT_AI_SETTINGS } from '../utils/aiDefaults';
import type { CollectionItem } from '../types';

const { mockedUseApp, aiGenerateData } = vi.hoisted(() => ({ mockedUseApp: vi.fn(), aiGenerateData: vi.fn() }));
vi.mock('../store', () => ({ useApp: mockedUseApp }));
vi.mock('../api', () => ({
  aiGenerateData,
  toAiApiError: (e: { code?: string; message?: string }) => Object.assign(new Error(e?.message ?? 'x'), { code: e?.code ?? 'INTERNAL' }),
}));
vi.mock('./AiPreviewDialog', () => ({ default: () => <div role="dialog" aria-label="preview" /> }));

import DataGenDialog from './DataGenDialog';

const items = [{
  id: 'a', name: 'Create user',
  request: {
    method: 'POST', url: { raw: '{{baseUrl}}/users' },
    header: [{ key: 'Authorization', value: 'Bearer {{apiToken}}' }],
    body: { mode: 'raw', raw: '{"email": "{{email}}", "age": {{age}}, "secretNote": "{{note}}"}' },
  },
}] as unknown as CollectionItem[];

function mockApp(aiOn: boolean) {
  const dispatch = vi.fn();
  mockedUseApp.mockReturnValue({
    state: {
      ai: { settings: { ...DEFAULT_AI_SETTINGS, enabled: aiOn, consentGiven: aiOn, features: { ...DEFAULT_AI_SETTINGS.features, dataGen: aiOn } } },
      environments: [{ _id: 'e', name: 'E', values: [{ key: 'note', value: 'TOP-SECRET-VALUE', enabled: true, secret: true }] }],
      globalVariables: {}, globalVariableMeta: {},
    },
    dispatch,
  });
  return dispatch;
}

describe('DataGenDialog', () => {
  beforeEach(() => { mockedUseApp.mockReset(); aiGenerateData.mockReset(); });
  afterEach(() => cleanup());

  it('shows the responsibility warning, pre-checks the data variables only, and needs no AI', async () => {
    mockApp(false);
    render(<DataGenDialog items={items} onUse={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId('datagen-warning')).toHaveTextContent(/APIs you are responsible for/);
    expect(screen.getByTestId('datagen-warning')).toHaveTextContent(/not a security scanner/);
    expect(screen.getByRole('checkbox', { name: 'Use email' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Use age' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Use baseUrl' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Use apiToken' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Use note' })).not.toBeChecked();
    expect(screen.queryByRole('button', { name: /Generate with AI/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Use for this run' })).toBeDisabled();
  });

  it('generates locally, previews a table, and hands a virtual CSV file to the runner', async () => {
    mockApp(false);
    const onUse = vi.fn();
    const onClose = vi.fn();
    render(<DataGenDialog items={items} onUse={onUse} onClose={onClose} />);
    await userEvent.click(screen.getByRole('button', { name: 'Generate (no AI)' }));
    expect(screen.getByTestId('datagen-result')).toBeInTheDocument();
    expect(screen.getAllByText(/^boundary: email empty$/).length).toBe(1);
    await userEvent.click(screen.getByRole('button', { name: 'Use for this run' }));
    expect(onClose).toHaveBeenCalled();
    const file = onUse.mock.calls[0][0] as File;
    expect(file.name).toBe('generated-data.csv');
    const text = await file.text();
    expect(text.split('\n')[0]).toBe('case,expected_status,email,age');
    expect(text).not.toContain('apiToken');
    expect(aiGenerateData).not.toHaveBeenCalled();
  });

  it('the AI button sends names, types and limits only, and no secret variable value', async () => {
    mockApp(true);
    aiGenerateData.mockResolvedValue({
      rows: [{ case: 'ok', category: 'valid', expected_status: 200, values: { email: 'a@example.com', age: '3' } }],
      columns: ['email', 'age'], requested: 30, returned: 1, dropped: 0, blocked: 0, warnings: [], shapeOnly: false,
    });
    render(<DataGenDialog items={items} onUse={vi.fn()} onClose={vi.fn()} />);
    expect(aiGenerateData).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: /Generate with AI/ }));
    await waitFor(() => expect(aiGenerateData).toHaveBeenCalledTimes(1));
    const payload = aiGenerateData.mock.calls[0][0];
    expect(payload.fields.map((f: { name: string }) => f.name)).toEqual(['email', 'age']);
    expect(payload.secretValues).toEqual(['TOP-SECRET-VALUE']);
    expect(JSON.stringify({ ...payload, secretValues: undefined })).not.toContain('TOP-SECRET-VALUE');
    expect(JSON.stringify(payload.fields)).not.toMatch(/example\.com/);
    await waitFor(() => expect(screen.getByText('AI-generated')).toBeInTheDocument());
  });

  it('shows a model error and keeps the dialog usable', async () => {
    mockApp(true);
    aiGenerateData.mockRejectedValue({ code: 'INVALID_OUTPUT', message: 'The model returned output that does not match' });
    render(<DataGenDialog items={items} onUse={vi.fn()} onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /Generate with AI/ }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/does not match/));
    expect(screen.getByRole('button', { name: 'Generate (no AI)' })).toBeEnabled();
  });

  it('freezes the columns with the rows: changing the checkboxes after generating cannot misalign the CSV', async () => {
    mockApp(false);
    const onUse = vi.fn();
    render(<DataGenDialog items={items} onUse={onUse} onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Generate (no AI)' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Use age' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Use baseUrl' }));
    await userEvent.click(screen.getByRole('button', { name: 'Use for this run' }));
    const text = await (onUse.mock.calls[0][0] as File).text();
    expect(text.split('\n')[0]).toBe('case,expected_status,email,age');
    const first = text.split('\n')[1].split(',');
    expect(first.length).toBe(4);
  });

  it('refuses more than 30 columns with an explanation', async () => {
    mockApp(false);
    const many = [{
      id: 'm', name: 'Many',
      request: { method: 'POST', url: { raw: '{{baseUrl}}/x' }, body: { mode: 'raw', raw: JSON.stringify(Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`f${i}`, `{{field${i}}}`]))) } },
    }] as unknown as CollectionItem[];
    render(<DataGenDialog items={many} onUse={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole('alert')).toHaveTextContent(/at most 30/);
    expect(screen.getByRole('button', { name: 'Generate (no AI)' })).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Use field0' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Use field1' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Use field2' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Use field3' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Use field4' }));
    expect(screen.getByRole('button', { name: 'Generate (no AI)' })).toBeEnabled();
  });

  it('shows a variable named like a dataset column as reserved and does not let it be selected', async () => {
    mockApp(false);
    const res = [{ id: 'r', name: 'R', request: { method: 'GET', url: { raw: '/x/{{case}}/{{email}}' } } }] as unknown as CollectionItem[];
    render(<DataGenDialog items={res} onUse={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole('checkbox', { name: 'Use case' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Use case' })).not.toBeChecked();
    expect(screen.getByText(/reserved: case is a column of the dataset itself/)).toBeInTheDocument();
  });

  it('unmounting during an AI call clears the in-flight flag', async () => {
    const dispatch = mockApp(true);
    aiGenerateData.mockImplementation(() => new Promise(() => {}));
    const { unmount } = render(<DataGenDialog items={items} onUse={vi.fn()} onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: /Generate with AI/ }));
    dispatch.mockClear();
    unmount();
    expect(dispatch).toHaveBeenCalledWith({ type: 'AI_REQUEST_DONE', payload: 'dataGen' });
  });
});
