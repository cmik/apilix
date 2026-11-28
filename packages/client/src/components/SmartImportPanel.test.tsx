// @vitest-environment jsdom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { DEFAULT_AI_SETTINGS } from '../utils/aiDefaults';
import { validatePostmanCollection } from '../utils/postmanValidator';

const { mockedUseApp, aiImportDocs } = vi.hoisted(() => ({ mockedUseApp: vi.fn(), aiImportDocs: vi.fn() }));
vi.mock('../store', () => ({ useApp: mockedUseApp, generateId: () => `id-${Math.random().toString(36).slice(2, 8)}` }));
vi.mock('../api', () => ({
  aiImportDocs,
  toAiApiError: (e: { code?: string; message?: string }) => Object.assign(new Error(e?.message ?? 'x'), { code: e?.code ?? 'INTERNAL' }),
}));
vi.mock('./AiPreviewDialog', () => ({ default: () => <div role="dialog" aria-label="preview" /> }));
vi.mock('./Toast', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }) }));

import SmartImportPanel from './SmartImportPanel';

const TOKEN = 'abcdef1234567890abcdef1234567890';
const DOC = `# Customers API

The customers endpoint lets you list and create customers. POST /v1/customers needs a name and an email in a JSON body.

curl -X GET https://api.shop.test/v1/orders -H 'Authorization: Bearer ${TOKEN}'
`;

function mockApp(aiOn: boolean) {
  const dispatch = vi.fn();
  mockedUseApp.mockReturnValue({
    state: {
      ai: { settings: { ...DEFAULT_AI_SETTINGS, enabled: aiOn, consentGiven: aiOn, model: 'm', features: { ...DEFAULT_AI_SETTINGS.features, smartImport: aiOn } } },
      environments: [{ _id: 'e', name: 'E', values: [{ key: 'old', value: 'ENV-SECRET-VALUE', enabled: true, secret: true }] }],
      globalVariables: {}, globalVariableMeta: {},
    },
    dispatch,
  });
  return dispatch;
}

async function paste(text: string) {
  fireEvent.change(screen.getByLabelText('Documentation text'), { target: { value: text } });
  await userEvent.click(screen.getByRole('button', { name: 'Analyze' }));
}

describe('SmartImportPanel', () => {
  beforeEach(() => { mockedUseApp.mockReset(); aiImportDocs.mockReset(); });
  afterEach(() => cleanup());

  it('analyses locally with AI off: finds curl, hides the secret value, offers no model step', async () => {
    mockApp(false);
    render(<SmartImportPanel onClose={vi.fn()} />);
    await paste(DOC);
    const analysis = screen.getByTestId('smart-import-analysis');
    expect(analysis).toHaveTextContent(/1\s*request\(s\) from curl/);
    expect(analysis).toHaveTextContent('{{token}}');
    expect(analysis).not.toHaveTextContent(TOKEN);
    expect(screen.queryByRole('button', { name: /Extract/ })).toBeNull();
    expect(screen.getByText(/Enable Smart import in Settings/)).toBeInTheDocument();
    expect(aiImportDocs).not.toHaveBeenCalled();
  });

  it('shows the sizes before sending, and sends only the secret-free remainder after the click', async () => {
    mockApp(true);
    aiImportDocs.mockResolvedValue({
      endpoints: [
        { name: 'List customers', method: 'GET', url: '{{baseUrl}}/v1/customers', folder: 'Customers' },
        { name: 'Create customer', method: 'POST', url: '{{baseUrl}}/v1/customers', folder: 'Customers', body: { mode: 'raw', language: 'json', raw: '{"name":"x","email":"y@z.test"}' } },
      ],
      dropped: 0, duplicates: 0, warnings: [],
    });
    render(<SmartImportPanel onClose={vi.fn()} />);
    await paste(DOC);
    expect(screen.getByTestId('smart-import-analysis')).toHaveTextContent(/Would be sent in\s*1\s*section\(s\)/);
    expect(aiImportDocs).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: /Extract the rest with AI/ }));
    await waitFor(() => expect(aiImportDocs).toHaveBeenCalledTimes(1));
    const payload = aiImportDocs.mock.calls[0][0];
    expect(payload.text).toContain('Customers API');
    expect(payload.text).not.toContain(TOKEN);
    expect(payload.text).not.toContain('curl');
    expect(payload.knownEndpoints).toEqual([{ method: 'GET', url: 'https://api.shop.test/v1/orders' }]);
    expect(payload.secretValues).toEqual(['ENV-SECRET-VALUE']);
    await waitFor(() => expect(screen.getAllByText('AI')).toHaveLength(2));
  });

  it('imports the selected requests as a valid collection plus an environment holding the credential as a secret', async () => {
    const dispatch = mockApp(true);
    aiImportDocs.mockResolvedValue({
      endpoints: [{ name: 'List customers', method: 'GET', url: '{{baseUrl}}/v1/customers' }, { name: 'Dup of orders', method: 'GET', url: '/v1/orders' }],
      dropped: 0, duplicates: 0, warnings: [],
    });
    const onClose = vi.fn();
    render(<SmartImportPanel onClose={onClose} />);
    await paste(DOC);
    await userEvent.click(screen.getByRole('button', { name: /Extract the rest with AI/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Import 2 request/ })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: /Import 2 request/ }));
    const added = dispatch.mock.calls.find(c => c[0].type === 'ADD_COLLECTION')![0].payload;
    expect(validatePostmanCollection(added).valid).toBe(true);
    expect(JSON.stringify(added)).not.toContain(TOKEN);
    const env = dispatch.mock.calls.find(c => c[0].type === 'ADD_ENVIRONMENT')![0].payload;
    expect(env.values.find((v: { key: string }) => v.key === 'token')).toMatchObject({ value: TOKEN, secret: true });
    expect(env.values.find((v: { key: string }) => v.key === 'baseUrl')).toMatchObject({ value: '' });
    expect(onClose).toHaveBeenCalled();
  });

  it('keeps what was found when a later section fails, and says so', async () => {
    mockApp(true);
    const long = Array.from({ length: 60 }, (_, i) => `## Topic ${i}\n${'This topic describes behaviour of the shop API in plain prose. '.repeat(8)}\n`).join('\n');
    aiImportDocs
      .mockResolvedValueOnce({ endpoints: [{ name: 'A', method: 'GET', url: '/a' }], dropped: 0, duplicates: 0, warnings: [] })
      .mockRejectedValueOnce({ code: 'RATE_LIMIT', message: 'Too many AI requests' });
    render(<SmartImportPanel onClose={vi.fn()} />);
    await paste(long);
    await userEvent.click(screen.getByRole('button', { name: /Extract the rest with AI/ }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/Too many AI requests.*kept below/));
    expect(screen.getByText('/a')).toBeInTheDocument();
  });

  it('a late answer for text A never lands in the analysis of text B, and the panel is usable again', async () => {
    const dispatch = mockApp(true);
    let resolveA: (v: unknown) => void = () => {};
    aiImportDocs.mockImplementationOnce(() => new Promise(r => { resolveA = r; }));
    render(<SmartImportPanel onClose={vi.fn()} />);
    await paste('# A\n' + 'Alpha documentation describing the alpha endpoint in plain prose only. '.repeat(3));
    await userEvent.click(screen.getByRole('button', { name: /Extract the rest with AI/ }));
    expect(screen.getByRole('button', { name: 'Analyze' })).toBeDisabled();
    // Editing the text while a run is in flight cancels it.
    fireEvent.change(screen.getByLabelText('Documentation text'), { target: { value: '# B\n' + 'Bravo documentation describing the bravo endpoint in plain prose only. '.repeat(3) } });
    expect(screen.getByRole('button', { name: 'Analyze' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Analyze' }));
    resolveA({ endpoints: [{ name: 'Alpha', method: 'GET', url: '/alpha' }], dropped: 0, duplicates: 0, warnings: [] });
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByText('/alpha')).toBeNull();
    expect(screen.getByRole('button', { name: /Extract the rest with AI/ })).toBeEnabled();
    expect(dispatch.mock.calls.filter(c => c[0].type === 'AI_REQUEST_DONE').length).toBeGreaterThanOrEqual(1);
  });

  it('keeps a deselection while later sections add more requests', async () => {
    mockApp(true);
    const long = Array.from({ length: 60 }, (_, i) => `## Topic ${i}\n${'This topic describes behaviour of the shop API in plain prose. '.repeat(8)}\n`).join('\n');
    let resolveSecond: (v: unknown) => void = () => {};
    aiImportDocs
      .mockResolvedValueOnce({ endpoints: [{ name: 'A', method: 'GET', url: '/a' }, { name: 'B', method: 'GET', url: '/b' }], dropped: 0, duplicates: 0, warnings: [] })
      .mockImplementationOnce(() => new Promise(r => { resolveSecond = r; }))
      .mockResolvedValue({ endpoints: [], dropped: 0, duplicates: 0, warnings: [] });
    render(<SmartImportPanel onClose={vi.fn()} />);
    await paste(long);
    await userEvent.click(screen.getByRole('button', { name: /Extract the rest with AI/ }));
    await waitFor(() => expect(screen.getByText('/b')).toBeInTheDocument());
    const boxB = screen.getByText('/b').closest('label')!.querySelector('input')!;
    await userEvent.click(boxB);
    expect(boxB).not.toBeChecked();
    resolveSecond({ endpoints: [{ name: 'C', method: 'GET', url: '/c' }], dropped: 0, duplicates: 0, warnings: [] });
    await waitFor(() => expect(screen.getByText('/c')).toBeInTheDocument());
    expect(screen.getByText('/b').closest('label')!.querySelector('input')!).not.toBeChecked();
    expect(screen.getByText('/a').closest('label')!.querySelector('input')!).toBeChecked();
    expect(screen.getByText('/c').closest('label')!.querySelector('input')!).toBeChecked();
  });

  it('says how many duplicate endpoints were skipped', async () => {
    mockApp(true);
    aiImportDocs.mockResolvedValue({
      endpoints: [{ name: 'Dup of orders', method: 'GET', url: '/v1/orders' }, { name: 'New', method: 'GET', url: '/v1/new' }],
      dropped: 0, duplicates: 2, duplicateKeys: ['GET /v1/customers', 'POST /v1/customers'], warnings: [],
    });
    render(<SmartImportPanel onClose={vi.fn()} />);
    await paste(DOC);
    await userEvent.click(screen.getByRole('button', { name: /Extract the rest with AI/ }));
    await waitFor(() => expect(screen.getByText(/3 duplicate endpoint\(s\) were skipped/)).toBeInTheDocument());
    expect(screen.getByText(/GET \/v1\/orders, GET \/v1\/customers, POST \/v1\/customers/)).toBeInTheDocument();
  });

  const LONG = Array.from({ length: 60 }, (_, i) => `## Topic ${i}\n${'This topic describes behaviour of the shop API in plain prose. '.repeat(8)}\n`).join('\n');

  it('Import stops the extraction in flight: no further model calls after it', async () => {
    mockApp(true);
    let resolveSecond: (v: unknown) => void = () => {};
    aiImportDocs
      .mockResolvedValueOnce({ endpoints: [{ name: 'A', method: 'GET', url: '/a' }], dropped: 0, duplicates: 0, warnings: [] })
      .mockImplementationOnce(() => new Promise(r => { resolveSecond = r; }))
      .mockResolvedValue({ endpoints: [{ name: 'Z', method: 'GET', url: '/z' }], dropped: 0, duplicates: 0, warnings: [] });
    render(<SmartImportPanel onClose={vi.fn()} />);
    await paste(LONG);
    await userEvent.click(screen.getByRole('button', { name: /Extract the rest with AI/ }));
    await waitFor(() => expect(screen.getByText('/a')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Import 1 request/ }));
    resolveSecond({ endpoints: [{ name: 'B', method: 'GET', url: '/b' }], dropped: 0, duplicates: 0, warnings: [] });
    await new Promise(r => setTimeout(r, 30));
    expect(aiImportDocs).toHaveBeenCalledTimes(2);
  });

  it('a re-extraction that fails before any section returns keeps the previous results and says so', async () => {
    mockApp(true);
    aiImportDocs
      .mockResolvedValueOnce({ endpoints: [{ name: 'A', method: 'GET', url: '/a' }], dropped: 0, duplicates: 0, warnings: [] })
      .mockRejectedValueOnce({ code: 'RATE_LIMIT', message: 'Too many AI requests' });
    render(<SmartImportPanel onClose={vi.fn()} />);
    await paste(DOC);
    await userEvent.click(screen.getByRole('button', { name: /Extract the rest with AI/ }));
    await waitFor(() => expect(screen.getByText('/a')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: /Extract again with AI/ }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/Too many AI requests\. The previous results are kept below\./));
    expect(screen.getByText('/a')).toBeInTheDocument();
  });

  it('unmounting during an extraction clears the in-flight flag', async () => {
    const dispatch = mockApp(true);
    aiImportDocs.mockImplementation(() => new Promise(() => {}));
    const { unmount } = render(<SmartImportPanel onClose={vi.fn()} />);
    await paste(DOC);
    await userEvent.click(screen.getByRole('button', { name: /Extract the rest with AI/ }));
    dispatch.mockClear();
    unmount();
    expect(dispatch).toHaveBeenCalledWith({ type: 'AI_REQUEST_DONE', payload: 'smartImport' });
  });

  it('refuses a PDF and non-text files without reading them', async () => {
    mockApp(false);
    const { container } = render(<SmartImportPanel onClose={vi.fn()} />);
    const input = container.querySelector('input[type=file]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['%PDF-1.4'], 'api.pdf', { type: 'application/pdf' })] } });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/PDF is not supported/));
    fireEvent.change(input, { target: { files: [new File(['x'], 'api.exe', { type: 'application/octet-stream' })] } });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/Only text, Markdown or HTML/));
  });
});
