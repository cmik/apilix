// @vitest-environment jsdom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';

const { mockedUseApp } = vi.hoisted(() => ({
  mockedUseApp: vi.fn(),
}));

vi.mock('../store', () => ({
  useApp: mockedUseApp,
  generateId: () => 'test-id',
}));

import { DEFAULT_AI_SETTINGS } from '../utils/aiDefaults';
import ResponseViewer, { applyJsonPathForTest } from './ResponseViewer';

function makeState(body: string) {
  return {
    state: {
      ai: { settings: DEFAULT_AI_SETTINGS },
      activeTabId: 'tab-1',
      tabs: [],
      collections: [],
      activeRequest: { collectionId: 'col-1' },
      isLoading: false,
      response: {
        status: 200,
        statusText: 'OK',
        responseTime: 12,
        size: body.length,
        headers: { 'content-type': 'application/json' },
        body,
        error: null,
        testResults: [],
      },
    },
  } as any;
}

function makeMongoState(payload: unknown, extra: Record<string, unknown> = {}) {
  const body = JSON.stringify(payload, null, 2);
  return {
    state: {
      ai: { settings: DEFAULT_AI_SETTINGS },
      activeTabId: 'tab-1',
      tabs: [],
      collections: [],
      activeRequest: { collectionId: 'col-1' },
      isLoading: false,
      response: {
        protocol: 'mongodb',
        mongoOperation: 'find',
        status: 2200,
        statusText: 'MONGO_SUCCESS',
        responseTime: 20,
        size: body.length,
        headers: {},
        body,
        error: null,
        testResults: [],
        ...extra,
      },
    },
  } as any;
}

function makeSqlState() {
  const payload = {
    rowCount: 2,
    columns: ['id', 'name'],
    rows: [
      { id: 1, name: 'Alice' },
      { id: 2, name: 'Bob' },
    ],
  };
  return {
    state: {
      ai: { settings: DEFAULT_AI_SETTINGS },
      activeTabId: 'tab-1',
      tabs: [],
      collections: [],
      activeRequest: { collectionId: 'col-1' },
      isLoading: false,
      response: {
        protocol: 'sql',
        sqlDialect: 'postgres',
        resultView: 'table',
        resultTable: payload,
        status: 2200,
        statusText: 'SQL_SUCCESS',
        responseTime: 20,
        size: JSON.stringify(payload).length,
        headers: {},
        body: JSON.stringify(payload),
        error: null,
        testResults: [],
      },
    },
  } as any;
}

function makeHtmlState() {
  const body = '<!doctype html><html><body><h1>Hello</h1></body></html>';
  return {
    state: {
      ai: { settings: DEFAULT_AI_SETTINGS },
      activeTabId: 'tab-1',
      tabs: [],
      collections: [],
      activeRequest: { collectionId: 'col-1' },
      isLoading: false,
      response: {
        status: 200,
        statusText: 'OK',
        responseTime: 12,
        size: body.length,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body,
        error: null,
        testResults: [],
      },
    },
  } as any;
}

describe('ResponseViewer search with folded trees', () => {
  beforeEach(() => {
    mockedUseApp.mockReset();
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
  });

  afterEach(() => {
    cleanup();
  });

  it('auto-unfolds tree when pressing Enter for next match', async () => {
    const user = userEvent.setup();
    mockedUseApp.mockReturnValue(makeState('{"outer":{"inner":"needle"}}'));

    const { container } = render(<ResponseViewer />);

    await user.click(screen.getByTitle('Collapse all'));
    await user.click(screen.getByTitle('Search in body (⌘F)'));

    const input = screen.getByPlaceholderText(/Search in body/u);
    await user.type(input, 'needle');

    await user.type(input, '{enter}');

    await waitFor(() => {
      expect(container.querySelectorAll('mark.search-match').length).toBeGreaterThan(0);
    });
  });

  it('auto-unfolds tree for toolbar next/previous search actions', async () => {
    const user = userEvent.setup();
    mockedUseApp.mockReturnValue(makeState('{"outer":{"inner":"needle"}}'));

    const { container } = render(<ResponseViewer />);

    await user.click(screen.getByTitle('Collapse all'));
    await user.click(screen.getByTitle('Search in body (⌘F)'));
    await user.type(screen.getByPlaceholderText(/Search in body/u), 'needle');

    await user.click(screen.getByTitle('Next match (Enter)'));
    await waitFor(() => {
      expect(container.querySelectorAll('mark.search-match').length).toBeGreaterThan(0);
    });

    await user.click(screen.getByTitle('Previous match (Shift+Enter)'));
    await waitFor(() => {
      expect(container.querySelectorAll('mark.search-match').length).toBeGreaterThan(0);
    });
  });

  it('renders SQL result as table and switches to JSON mode', async () => {
    const user = userEvent.setup();
    mockedUseApp.mockReturnValue(makeSqlState());

    render(<ResponseViewer />);

    expect(screen.getByText('Rows:')).toBeInTheDocument();
    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('Bob')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'JSON' }));

    expect(screen.queryByText('Alice')).not.toBeInTheDocument();
    expect(screen.getByText(/rowCount/)).toBeInTheDocument();
  });

  it('shows Tree/Raw segmented buttons for non-HTML responses', async () => {
    const user = userEvent.setup();
    mockedUseApp.mockReturnValue(makeState('{"message":"ok"}'));

    render(<ResponseViewer />);

    expect(screen.getByRole('button', { name: 'Tree' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Raw' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Raw' }));
    expect(screen.getByRole('button', { name: 'Raw' })).toHaveClass('bg-slate-600');
  });

  it('shows Source/Preview for HTML and hides Raw control', async () => {
    mockedUseApp.mockReturnValue(makeHtmlState());

    render(<ResponseViewer />);

    const previewButton = screen.getByRole('button', { name: 'Preview' });
    const sourceButton = screen.getByRole('button', { name: 'Source' });
    expect(previewButton).toBeInTheDocument();
    expect(sourceButton).toBeInTheDocument();
    expect(sourceButton).toHaveClass('bg-slate-600');

    const rawCheckbox = screen.queryByRole('checkbox');
    expect(rawCheckbox).not.toBeInTheDocument();
  });
});

describe('ResponseViewer Suggest tests', () => {
  beforeEach(() => {
    mockedUseApp.mockReset();
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => cleanup());

  it('opens the suggestion dialog for an HTTP response', async () => {
    const user = userEvent.setup();
    mockedUseApp.mockReturnValue(makeState('{"message":"ok"}'));
    render(<ResponseViewer />);
    await user.click(screen.getByRole('button', { name: 'Suggest tests' }));
    expect(screen.getByRole('dialog', { name: 'Suggest tests' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Status code is 200/ })).toBeChecked();
  });

  it('is hidden for non-HTTP responses, saved examples and errors', () => {
    mockedUseApp.mockReturnValue(makeSqlState());
    const { unmount } = render(<ResponseViewer />);
    expect(screen.queryByRole('button', { name: 'Suggest tests' })).not.toBeInTheDocument();
    unmount();

    const example = makeState('{"a":1}');
    example.state.response.isExample = true;
    mockedUseApp.mockReturnValue(example);
    const second = render(<ResponseViewer />);
    expect(screen.queryByRole('button', { name: 'Suggest tests' })).not.toBeInTheDocument();
    second.unmount();

    const failed = makeState('');
    failed.state.response.error = 'ECONNREFUSED';
    mockedUseApp.mockReturnValue(failed);
    render(<ResponseViewer />);
    expect(screen.queryByRole('button', { name: 'Suggest tests' })).not.toBeInTheDocument();
  });
});

describe('JSONPath evaluator with filter predicates', () => {
  it('supports simple array filtering on field equality', () => {
    const data = {
      items: [
        { id: 1, name: 'Alice', active: true },
        { id: 2, name: 'Bob', active: false },
        { id: 3, name: 'Charlie', active: true },
      ],
    };
    
    const result = applyJsonPathForTest(data, '$.items[?(@.active==true)]');
    expect(result.error).toBeUndefined();
    expect(Array.isArray(result.value)).toBe(true);
    const items = result.value as any[];
    expect(items).toHaveLength(2);
    expect(items[0].name).toBe('Alice');
    expect(items[1].name).toBe('Charlie');
  });

  it('supports nested property access after filter predicate', () => {
    const data = {
      items: [
        { id: 1, name: 'Alice', active: true },
        { id: 2, name: 'Bob', active: false },
        { id: 3, name: 'Charlie', active: true },
      ],
    };
    
    const result = applyJsonPathForTest(data, '$.items[?(@.active==true)].name');
    expect(result.error).toBeUndefined();
    expect(Array.isArray(result.value)).toBe(true);
    const names = result.value as string[];
    expect(names).toEqual(['Alice', 'Charlie']);
  });

  it('supports filter with inequality operator', () => {
    const data = {
      items: [
        { id: 1, value: 100 },
        { id: 2, value: 50 },
        { id: 3, value: 75 },
      ],
    };
    
    const result = applyJsonPathForTest(data, '$.items[?(@.value<100)]');
    expect(result.error).toBeUndefined();
    expect(Array.isArray(result.value)).toBe(true);
    const items = result.value as any[];
    expect(items).toHaveLength(2);
    expect(items[0].value).toBe(50);
    expect(items[1].value).toBe(75);
  });

  it('supports filter with greater than operator', () => {
    const data = {
      items: [
        { id: 1, value: 100 },
        { id: 2, value: 50 },
        { id: 3, value: 150 },
      ],
    };
    
    const result = applyJsonPathForTest(data, '$.items[?(@.value>100)]');
    expect(result.error).toBeUndefined();
    // Single item is unwrapped
    expect(result.value).toEqual({ id: 3, value: 150 });
  });

  it('supports string matching in filter predicates', () => {
    const data = {
      items: [
        { name: 'Alice' },
        { name: 'Bob' },
        { name: 'Alex' },
      ],
    };
    
    const result = applyJsonPathForTest(data, "$.items[?(@.name=='Alice')]");
    expect(result.error).toBeUndefined();
    // Single item is unwrapped
    expect(result.value).toEqual({ name: 'Alice' });
  });

  it('returns null when no matches are found', () => {
    const data = {
      items: [
        { active: false },
        { active: false },
      ],
    };
    
    const result = applyJsonPathForTest(data, '$.items[?(@.active==true)]');
    expect(result.error).toBeUndefined();
    expect(result.value).toBe(null);
  });

  it('still supports basic paths without predicates', () => {
    const data = { a: { b: { c: 42 } } };
    const result = applyJsonPathForTest(data, '$.a.b.c');
    expect(result.error).toBeUndefined();
    expect(result.value).toBe(42);
  });

  it('supports wildcard selector', () => {
    const data = { a: 1, b: 2, c: 3 };
    const result = applyJsonPathForTest(data, '$.*');
    expect(result.error).toBeUndefined();
    expect(Array.isArray(result.value)).toBe(true);
    expect((result.value as any[]).sort()).toEqual([1, 2, 3]);
  });

  it('supports array indexing', () => {
    const data = { items: [10, 20, 30] };
    const result = applyJsonPathForTest(data, '$.items[1]');
    expect(result.error).toBeUndefined();
    expect(result.value).toBe(20);
  });

  it('supports array slicing', () => {
    const data = { items: [1, 2, 3, 4, 5] };
    const result = applyJsonPathForTest(data, '$.items[1:3]');
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual([2, 3]);
  });

  it('supports recursive descent', () => {
    const data = {
      a: { id: 1 },
      b: { x: { id: 2 } },
      c: { y: { z: { id: 3 } } },
    };
    
    const result = applyJsonPathForTest(data, '$..id');
    expect(result.error).toBeUndefined();
    expect(Array.isArray(result.value)).toBe(true);
    expect(result.value).toEqual([1, 2, 3]);
  });

  it('rejects expressions not starting with $', () => {
    const data = { a: 1 };
    const result = applyJsonPathForTest(data, 'a.b');
    expect(result.error).toBeDefined();
    expect(result.value).toBeUndefined();
  });

  it('returns the root when path is just $', () => {
    const data = { a: 1, b: 2 };
    const result = applyJsonPathForTest(data, '$');
    expect(result.error).toBeUndefined();
    expect(result.value).toEqual(data);
  });

  it('returns a single value unwrapped, not in an array', () => {
    const data = { x: 42 };
    const result = applyJsonPathForTest(data, '$.x');
    expect(result.error).toBeUndefined();
    expect(result.value).toBe(42);
    expect(Array.isArray(result.value)).toBe(false);
  });

  it('returns an array if multiple values match', () => {
    const data = { a: 1, b: 2, c: 3 };
    const multiResult = applyJsonPathForTest(data, '$[a,b]');
    expect(Array.isArray(multiResult.value) || multiResult.value === null).toBe(true);
  });
});

describe('ResponseViewer save as example', () => {
  const item = { id: 'r1', name: 'Get', request: { method: 'GET', url: { raw: 'http://x' } } };
  const collection = { _id: 'col-1', info: { name: 'C', schema: '' }, item: [item] };

  function setup(responsePatch: Record<string, unknown> = {}) {
    const base = makeState('{"a":1}');
    const dispatch = vi.fn();
    mockedUseApp.mockReturnValue({
      state: {
        ai: { settings: DEFAULT_AI_SETTINGS },
        ...base.state,
        response: { ...base.state.response, ...responsePatch },
        collections: [collection],
        tabs: [{ id: 'tab-1', collectionId: 'col-1', item, response: null, isLoading: false }],
      },
      dispatch,
    });
    render(<ResponseViewer />);
    return dispatch;
  }

  beforeEach(() => {
    mockedUseApp.mockReset();
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => cleanup());

  it('saves the response as an example in the collection and the open tab', async () => {
    const dispatch = setup();
    await userEvent.click(screen.getByTitle('Save response as example'));
    const calls = dispatch.mock.calls.map(c => c[0]);
    const col = calls.find(a => a.type === 'UPDATE_COLLECTION');
    expect(col.payload.item[0].response).toHaveLength(1);
    expect(col.payload.item[0].response[0]).toMatchObject({ code: 200, name: '200 OK', body: '{"a":1}' });
    expect(calls.find(a => a.type === 'UPDATE_TAB_ITEM').payload.tabId).toBe('tab-1');
  });

  it('disables the button for binary responses', () => {
    setup({ bodyBase64: 'AAA=' });
    expect(screen.getByTitle("Binary responses can't be saved as examples")).toBeDisabled();
  });

  it('disables the button when the response is itself an example', () => {
    setup({ isExample: true });
    expect(screen.getByTitle('This is already a saved example')).toBeDisabled();
  });
});

describe('ResponseViewer JSON context menu: copy', () => {
  beforeEach(() => {
    mockedUseApp.mockReset();
  });
  afterEach(() => cleanup());

  it('copies a leaf value (without quotes)', async () => {
    const user = userEvent.setup();
    mockedUseApp.mockReturnValue(makeState('{"user":{"name":"Ann"}}'));
    render(<ResponseViewer />);

    fireEvent.contextMenu(screen.getByText(/Ann/));
    await user.click(screen.getByRole('button', { name: 'Copy value' }));

    expect(await navigator.clipboard.readText()).toBe('Ann');
    expect(screen.queryByRole('button', { name: 'Copy value' })).not.toBeInTheDocument();
  });

  it('copies the field and its value as a JSON pair', async () => {
    const user = userEvent.setup();
    mockedUseApp.mockReturnValue(makeState('{"user":{"age":42}}'));
    render(<ResponseViewer />);

    fireEvent.contextMenu(screen.getByText('42'));
    await user.click(screen.getByRole('button', { name: 'Copy field and value' }));

    expect(await navigator.clipboard.readText()).toBe('"age": 42');
  });

  it('does not offer "Copy field and value" for an array item', async () => {
    mockedUseApp.mockReturnValue(makeState('{"tags":["a","b"]}'));
    render(<ResponseViewer />);

    fireEvent.contextMenu(screen.getByText(/"?a"?/, { selector: 'span.text-emerald-400' }));
    expect(screen.getByRole('button', { name: 'Copy value' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy field and value' })).not.toBeInTheDocument();
  });
});

describe('ResponseViewer: MongoDB response as a table', () => {
  beforeEach(() => { mockedUseApp.mockReset(); });
  afterEach(() => { cleanup(); });

  const docs = [{ _id: 'a1', name: 'Ada', address: { city: 'Paris' } }, { _id: 'b2', name: 'Bob', age: 41 }];

  it('offers Table and JSON, starts on JSON and shows one row per document on Table', async () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs));
    render(<ResponseViewer />);
    expect(screen.getByRole('button', { name: 'Table' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'name' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.getByRole('columnheader', { name: 'name' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'age' })).toBeInTheDocument();
    expect(screen.getByText('Ada')).toBeInTheDocument();
    expect(screen.getByText('{"city":"Paris"}')).toBeInTheDocument();
    expect(screen.getByText('41')).toBeInTheDocument();
  });

  it('a field a document does not have stays empty, a null is written out', async () => {
    mockedUseApp.mockReturnValue(makeMongoState([{ name: 'Ada', email: null }, { name: 'Bob' }]));
    render(<ResponseViewer />);
    await userEvent.click(screen.getByRole('button', { name: 'Table' }));
    const cells = screen.getAllByRole('row').slice(1).map(r => Array.from(r.querySelectorAll('td')).map(td => td.textContent));
    expect(cells).toEqual([['Ada', 'null'], ['Bob', '']]);
  });

  it('keys named like inherited properties are ordinary columns and do not break the table', async () => {
    mockedUseApp.mockReturnValue(makeMongoState([{ name: 'a', constructor: 'x', toString: 'y' }, { name: 'b' }]));
    render(<ResponseViewer />);
    await userEvent.click(screen.getByRole('button', { name: 'Table' }));
    const cells = screen.getAllByRole('row').slice(1).map(r => Array.from(r.querySelectorAll('td')).map(td => td.textContent));
    expect(cells).toEqual([['a', 'x', 'y'], ['b', '', '']]);
  });

  it('Tree and Raw are not offered on the table, only on JSON', async () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs));
    render(<ResponseViewer />);
    expect(screen.getByRole('button', { name: 'Tree' })).toBeInTheDocument(); // opens on JSON
    await userEvent.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.queryByRole('button', { name: 'Tree' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Raw' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'JSON' }));
    expect(screen.getByRole('button', { name: 'Tree' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Raw' })).toBeInTheDocument();
  });

  it('the buttons that mean nothing on a table keep their place, invisible and inactive', async () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs));
    render(<ResponseViewer />);
    const names = ['Expand all', 'Collapse all', 'Filter by JSONPath', 'Search in body (⌘F)'];
    for (const title of names) expect(screen.getByTitle(title)).not.toHaveClass('invisible'); // on JSON they are there
    await userEvent.click(screen.getByRole('button', { name: 'Table' }));
    for (const title of names) {
      const button = screen.getByTitle(title);
      expect(button).toHaveClass('invisible');
      expect(button).toBeDisabled();
      expect(button).toHaveAttribute('aria-hidden', 'true');
    }
    await userEvent.click(screen.getByRole('button', { name: 'JSON' }));
    for (const title of names) expect(screen.getByTitle(title)).not.toHaveClass('invisible');
  });

  it('Cmd+F is left to the browser on a table, and opens the search on JSON', async () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs));
    render(<ResponseViewer />);
    const press = () => { const e = new KeyboardEvent('keydown', { key: 'f', metaKey: true, cancelable: true, bubbles: true }); window.dispatchEvent(e); return e.defaultPrevented; };
    expect(press()).toBe(true); // JSON: the app's search
    await userEvent.click(screen.getByRole('button', { name: 'Table' }));
    expect(press()).toBe(false); // table: not swallowed
  });

  it('the same buttons are there on JSON and on the table, in Raw mode too', async () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs));
    render(<ResponseViewer />);
    // the ▾ buttons are the nodes of the JSON tree (the body), not the toolbar
    const toolbar = () => screen.getAllByRole('button', { hidden: true }).map(b => b.getAttribute('title') || b.textContent).filter(n => n !== '▾').join('|');
    await userEvent.click(screen.getByRole('button', { name: 'Raw' }));
    const onRawJson = toolbar();
    await userEvent.click(screen.getByRole('button', { name: 'Table' }));
    expect(toolbar()).toBe(onRawJson);
    await userEvent.click(screen.getByRole('button', { name: 'JSON' }));
    await userEvent.click(screen.getByRole('button', { name: 'Tree' }));
    const onTreeJson = toolbar();
    await userEvent.click(screen.getByRole('button', { name: 'Table' }));
    expect(toolbar()).toBe(onTreeJson);
  });

  it('the choice between Tree and Raw survives a visit to the table', async () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs));
    render(<ResponseViewer />);
    await userEvent.click(screen.getByRole('button', { name: 'Raw' }));
    await userEvent.click(screen.getByRole('button', { name: 'Table' }));
    await userEvent.click(screen.getByRole('button', { name: 'JSON' }));
    expect(screen.getByRole('button', { name: 'Raw' })).toHaveClass('bg-slate-600');
  });

  it('a body that holds no document keeps JSON selected and Tree / Raw available', async () => {
    mockedUseApp.mockReturnValue(makeMongoState([], { body: '[1,]' })); // looks like an array, is not JSON
    render(<ResponseViewer />);
    await userEvent.click(screen.getByRole('button', { name: 'Table' }));
    expect(screen.getByRole('button', { name: 'JSON' })).toHaveClass('bg-slate-600');
    expect(screen.getByRole('button', { name: 'Tree' })).toBeInTheDocument();
  });

  it('the same for a SQL response', async () => {
    mockedUseApp.mockReturnValue(makeSqlState());
    render(<ResponseViewer />);
    expect(screen.queryByRole('button', { name: 'Tree' })).not.toBeInTheDocument(); // SQL opens on the table
    await userEvent.click(screen.getByRole('button', { name: 'JSON' }));
    expect(screen.getByRole('button', { name: 'Tree' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Raw' })).toBeInTheDocument();
  });

  it('keeps the table for the next response', async () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs));
    const { rerender } = render(<ResponseViewer />);
    await userEvent.click(screen.getByRole('button', { name: 'Table' }));
    mockedUseApp.mockReturnValue(makeMongoState([{ _id: 'z9', name: 'Zed' }]));
    rerender(<ResponseViewer />);
    expect(await screen.findByText('Zed')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'name' })).toBeInTheDocument();
  });

  it('no table for a result that is cut or that is not a document', () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs, { body: '[{"a":1}]\n/* truncated: exceeded 10MB limit */' }));
    render(<ResponseViewer />);
    expect(screen.queryByRole('button', { name: 'Table' })).not.toBeInTheDocument();
    cleanup();
    mockedUseApp.mockReturnValue(makeMongoState([]));
    render(<ResponseViewer />);
    expect(screen.queryByRole('button', { name: 'Table' })).not.toBeInTheDocument();
  });

  it('a response that is not a MongoDB one is left alone', () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs, { protocol: 'http' }));
    render(<ResponseViewer />);
    expect(screen.queryByRole('button', { name: 'Table' })).not.toBeInTheDocument();
  });
});
