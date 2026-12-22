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

const viewSelect = () => screen.getByRole('combobox', { name: 'Response view' }) as HTMLSelectElement;
const optionLabels = () => Array.from(viewSelect().options).map(o => o.text);
const pick = (label: string) => userEvent.selectOptions(viewSelect(), label);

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
    mockedUseApp.mockReturnValue(makeSqlState());

    render(<ResponseViewer />);

    expect(screen.getByText('Rows:')).toBeInTheDocument();
    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('Bob')).toBeInTheDocument();

    await pick('Tree');

    expect(screen.queryByText('Alice')).not.toBeInTheDocument();
    expect(screen.getByText(/rowCount/)).toBeInTheDocument();
  });

  it('shows Tree/Raw segmented buttons for non-HTML responses', async () => {
    mockedUseApp.mockReturnValue(makeState('{"message":"ok"}'));

    render(<ResponseViewer />);

    expect(optionLabels()).toEqual(['Tree', 'Raw']);

    await pick('Raw');
    expect(viewSelect()).toHaveValue('raw');
  });

  it('shows Source/Preview for HTML and hides Raw control', async () => {
    mockedUseApp.mockReturnValue(makeHtmlState());

    render(<ResponseViewer />);

    expect(optionLabels()).toEqual(['Source', 'Preview']);
    expect(viewSelect()).toHaveValue('source');
    await pick('Preview');
    expect(viewSelect()).toHaveValue('preview');

    const rawCheckbox = screen.queryByRole('checkbox');
    expect(rawCheckbox).not.toBeInTheDocument();
    expect(screen.queryByTestId('html-preview-scripts-note')).not.toBeInTheDocument();
  });

  it('web version: the HTML preview says that scripts and files from other sites may not load', async () => {
    vi.stubEnv('VITE_APILIX_LIGHT', '1');
    mockedUseApp.mockReturnValue(makeHtmlState());
    render(<ResponseViewer />);
    await pick('Preview');
    expect(screen.getByTestId('html-preview-scripts-note')).toHaveTextContent(/Scripts and files from other sites/);
    vi.unstubAllEnvs();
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

  it('copies a whole object from its line: the value, or the field and its value', async () => {
    const user = userEvent.setup();
    mockedUseApp.mockReturnValue(makeState('{"user":{"name":"Ann","tags":["a","b"]}}'));
    render(<ResponseViewer />);

    fireEvent.contextMenu(screen.getByText('user'));
    // variables are for plain values: a node only offers the copies
    expect(screen.queryByRole('button', { name: /Save as variable/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Copy value' }));
    expect(JSON.parse(await navigator.clipboard.readText())).toEqual({ name: 'Ann', tags: ['a', 'b'] });

    fireEvent.contextMenu(screen.getByText('user'));
    await user.click(screen.getByRole('button', { name: 'Copy field and value' }));
    const text = await navigator.clipboard.readText();
    expect(text.startsWith('"user": {')).toBe(true);
    expect(JSON.parse(`{${text}}`)).toEqual({ user: { name: 'Ann', tags: ['a', 'b'] } });
  });

  it('leaves the browser menu when some text is selected', () => {
    mockedUseApp.mockReturnValue(makeState('{"user":{"name":"Ann"}}'));
    render(<ResponseViewer />);
    const spy = vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => 'user' } as unknown as Selection);
    try {
      expect(fireEvent.contextMenu(screen.getByText('user'))).toBe(true); // not cancelled
      expect(screen.queryByRole('button', { name: 'Copy value' })).not.toBeInTheDocument();
    } finally { spy.mockRestore(); }
    expect(fireEvent.contextMenu(screen.getByText('user'))).toBe(false);
    expect(screen.getByRole('button', { name: 'Copy value' })).toBeInTheDocument();
  });

  it('copies an array, a collapsed node and an empty one', async () => {
    const user = userEvent.setup();
    mockedUseApp.mockReturnValue(makeState('{"tags":["a","b"],"none":{},"list":[]}'));
    render(<ResponseViewer />);

    fireEvent.contextMenu(screen.getByText('tags'));
    await user.click(screen.getByRole('button', { name: 'Copy value' }));
    expect(JSON.parse(await navigator.clipboard.readText())).toEqual(['a', 'b']);

    fireEvent.contextMenu(screen.getByText('none'));
    await user.click(screen.getByRole('button', { name: 'Copy value' }));
    expect(await navigator.clipboard.readText()).toBe('{}');

    fireEvent.contextMenu(screen.getByText('list'));
    await user.click(screen.getByRole('button', { name: 'Copy field and value' }));
    expect(await navigator.clipboard.readText()).toBe('"list": []');

    await user.click(screen.getAllByText('▾')[0]); // collapse the root, copy it from its line
    fireEvent.contextMenu(screen.getByText(/3 keys/));
    await user.click(screen.getByRole('button', { name: 'Copy value' }));
    expect(JSON.parse(await navigator.clipboard.readText())).toEqual({ tags: ['a', 'b'], none: {}, list: [] });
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
    expect(optionLabels()).toEqual(['Table', 'Tree', 'Raw']);
    expect(viewSelect()).toHaveValue('tree'); // opens on the JSON tree
    expect(screen.queryByRole('columnheader', { name: 'name' })).not.toBeInTheDocument();
    await pick('Table');
    expect(screen.getByRole('columnheader', { name: 'name' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'age' })).toBeInTheDocument();
    expect(screen.getByText('Ada')).toBeInTheDocument();
    expect(screen.getByText('{"city":"Paris"}')).toBeInTheDocument();
    expect(screen.getByText('41')).toBeInTheDocument();
  });

  it('a field a document does not have stays empty, a null is written out', async () => {
    mockedUseApp.mockReturnValue(makeMongoState([{ name: 'Ada', email: null }, { name: 'Bob' }]));
    render(<ResponseViewer />);
    await pick('Table');
    const cells = screen.getAllByRole('row').slice(1).map(r => Array.from(r.querySelectorAll('td')).map(td => td.textContent));
    expect(cells).toEqual([['Ada', 'null'], ['Bob', '']]);
  });

  it('keys named like inherited properties are ordinary columns and do not break the table', async () => {
    mockedUseApp.mockReturnValue(makeMongoState([{ name: 'a', constructor: 'x', toString: 'y' }, { name: 'b' }]));
    render(<ResponseViewer />);
    await pick('Table');
    const cells = screen.getAllByRole('row').slice(1).map(r => Array.from(r.querySelectorAll('td')).map(td => td.textContent));
    expect(cells).toEqual([['a', 'x', 'y'], ['b', '', '']]);
  });

  it('one list on the far right holds the views, and no other view button remains', async () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs));
    render(<ResponseViewer />);
    for (const name of ['Table', 'JSON', 'Tree', 'Raw']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    const toolbar = viewSelect().parentElement!;
    expect(toolbar.lastElementChild).toBe(viewSelect());
    await pick('Table');
    expect(viewSelect()).toHaveValue('table');
    expect(toolbar.lastElementChild).toBe(viewSelect());
    await pick('Raw');
    expect(viewSelect()).toHaveValue('raw');
  });

  it('the buttons that mean nothing on a table are removed, which leaves no gap on the right', async () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs));
    render(<ResponseViewer />);
    const names = ['Expand all', 'Collapse all', 'Filter by JSONPath', 'Search in body (⌘F)'];
    for (const title of names) expect(screen.getByTitle(title)).toBeInTheDocument(); // on JSON they are there
    await pick('Table');
    for (const title of names) expect(screen.queryByTitle(title)).not.toBeInTheDocument(); // not rendered: no gap
    await pick('Tree');
    for (const title of names) expect(screen.getByTitle(title)).toBeInTheDocument();
  });

  it('Cmd+F is left to the browser on a table, and opens the search on JSON', async () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs));
    render(<ResponseViewer />);
    const press = () => { const e = new KeyboardEvent('keydown', { key: 'f', metaKey: true, cancelable: true, bubbles: true }); window.dispatchEvent(e); return e.defaultPrevented; };
    expect(press()).toBe(true); // JSON: the app's search
    await pick('Table');
    expect(press()).toBe(false); // table: not swallowed
  });

  it('the table keeps every other toolbar button, in Raw mode too', async () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs));
    render(<ResponseViewer />);
    // the ▾ buttons are the nodes of the JSON tree (the body), not the toolbar
    const toolbar = () => screen.getAllByRole('button', { hidden: true }).map(b => b.getAttribute('title') || b.textContent).filter(n => n !== '▾').join('|');
    await pick('Raw');
    const onRawJson = toolbar();
    await pick('Table');
    const dropped = ['Expand all', 'Collapse all', 'Filter by JSONPath', 'Search in body (⌘F)'];
    const without = (list: string) => list.split('|').filter(n => !dropped.includes(n)).join('|');
    expect(toolbar()).toBe(without(onRawJson));
    await pick('Tree');
    const onTreeJson = toolbar();
    await pick('Table');
    expect(toolbar()).toBe(without(onTreeJson));
  });

  it('Raw, then the table, then back to a JSON view', async () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs));
    render(<ResponseViewer />);
    await pick('Raw');
    await pick('Table');
    expect(viewSelect()).toHaveValue('table');
    await pick('Raw');
    expect(viewSelect()).toHaveValue('raw');
    await pick('Tree');
    expect(viewSelect()).toHaveValue('tree');
  });

  it('a body that holds no document keeps the JSON view selected', async () => {
    mockedUseApp.mockReturnValue(makeMongoState([], { body: '[1,]' })); // looks like an array, is not JSON
    render(<ResponseViewer />);
    expect(optionLabels()).toContain('Table'); // offered on a cheap look at the body
    await pick('Table');
    expect(viewSelect()).toHaveValue('tree');
    expect(optionLabels()).toEqual(['Tree', 'Raw']); // no table: the entry is withdrawn instead of doing nothing
  });

  it('the same for a SQL response', async () => {
    mockedUseApp.mockReturnValue(makeSqlState());
    render(<ResponseViewer />);
    expect(optionLabels()).toEqual(['Table', 'Tree', 'Raw']);
    expect(viewSelect()).toHaveValue('table'); // SQL opens on the table
    await pick('Tree');
    expect(viewSelect()).toHaveValue('tree');
  });

  it('keeps the table for the next response', async () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs));
    const { rerender } = render(<ResponseViewer />);
    await pick('Table');
    mockedUseApp.mockReturnValue(makeMongoState([{ _id: 'z9', name: 'Zed' }]));
    rerender(<ResponseViewer />);
    expect(await screen.findByText('Zed')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'name' })).toBeInTheDocument();
  });

  it('no table for a result that is cut or that is not a document', () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs, { body: '[{"a":1}]\n/* truncated: exceeded 10MB limit */' }));
    render(<ResponseViewer />);
    expect(optionLabels()).not.toContain('Table');
    cleanup();
    mockedUseApp.mockReturnValue(makeMongoState([]));
    render(<ResponseViewer />);
    expect(optionLabels()).not.toContain('Table');
  });

  it('a response that is not a MongoDB one is left alone', () => {
    mockedUseApp.mockReturnValue(makeMongoState(docs, { protocol: 'http' }));
    render(<ResponseViewer />);
    expect(optionLabels()).not.toContain('Table');
  });
});
