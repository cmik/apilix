// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import MongoRequestPanel from './MongoRequestPanel';
import SqlRequestPanel from './SqlRequestPanel';
import GrpcRequestPanel from './GrpcRequestPanel';

vi.mock('../api', () => ({ describeGrpc: vi.fn(), reflectGrpc: vi.fn() }));
vi.mock('../store', () => ({ useApp: () => ({ state: { databases: [], settings: {} }, dispatch: () => undefined }) }));
vi.mock('./ScriptTab', () => ({ default: () => <div data-testid="script-tab" /> }));
vi.mock('./MongoPanel', () => ({ default: () => <div />, parseMongoConfig: () => null }));

afterEach(() => cleanup());

const base = {
  bodyRaw: '{}', preRequestScript: '', testScript: '', description: '', variableSuggestions: [],
  preRequestHasError: false, testHasError: false, activeTabId: 't', requestNames: [], requestItems: [],
  onBodyChange: () => undefined, onPreRequestChange: () => undefined, onTestChange: () => undefined,
  onDescriptionChange: () => undefined, onPreRequestSyntaxCheck: () => undefined, onTestSyntaxCheck: () => undefined,
};
const nodes = { assertionsTab: <div>ASSERTIONS-BODY</div>, schemaTab: <div>SCHEMA-BODY</div> };

const panels: Array<[string, (extra: object) => JSX.Element]> = [
  ['Mongo', e => <MongoRequestPanel {...base} resolvedVars={{}} {...e} />],
  ['SQL / Redis', e => <SqlRequestPanel {...base} method="MYSQL" databases={[]} {...e} />],
  ['gRPC', e => <GrpcRequestPanel {...base} {...e} />],
];

describe.each(panels)('%s request panel', (_name, make) => {
  it('has Assertions and Schema tabs showing what the builder gives', () => {
    render(make(nodes));
    fireEvent.click(screen.getByRole('button', { name: 'Assertions' }));
    expect(screen.getByText('ASSERTIONS-BODY')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Schema' }));
    expect(screen.getByText('SCHEMA-BODY')).toBeInTheDocument();
    expect(screen.queryByText('ASSERTIONS-BODY')).toBeNull();
  });

  it('has neither tab when the builder gives none', () => {
    render(make({}));
    expect(screen.queryByRole('button', { name: 'Assertions' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Schema' })).toBeNull();
  });
});
