// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { DatabaseConnection } from '../types';

const previewDataSource = vi.fn();
const listSqlObjects = vi.fn();
const listMongoDatabases = vi.fn();
const listMongoCollections = vi.fn();
vi.mock('../api', () => ({
  previewDataSource: (...a: unknown[]) => previewDataSource(...a),
  listSqlObjects: (...a: unknown[]) => listSqlObjects(...a),
  listMongoDatabases: (...a: unknown[]) => listMongoDatabases(...a),
  listMongoCollections: (...a: unknown[]) => listMongoCollections(...a),
}));

import DataSourceDialog from './DataSourceDialog';

const pg = { _id: 'pg', name: 'Shop PG', type: 'postgres' } as unknown as DatabaseConnection;
const mo = { _id: 'mo', name: 'Shop Mongo', type: 'mongodb' } as unknown as DatabaseConnection;
const redis = { _id: 'rd', name: 'Cache', type: 'redis' } as unknown as DatabaseConnection;
const rows = [{ id: '1', email: 'a@x.test' }, { id: '2', email: 'b@x.test' }];
const preview = { columns: ['id', 'email'], rows, total: 2, truncated: false };

const onUseOnce = vi.fn();
const onUseLive = vi.fn();
const onClose = vi.fn();
function renderDialog(databases: DatabaseConnection[], extra: Partial<React.ComponentProps<typeof DataSourceDialog>> = {}) {
  return render(<DataSourceDialog databases={databases} variables={{ env: 'prod' }} onUseOnce={onUseOnce} onUseLive={onUseLive} onClose={onClose} {...extra} />);
}

beforeEach(() => {
  [previewDataSource, listSqlObjects, listMongoDatabases, listMongoCollections, onUseOnce, onUseLive, onClose].forEach(f => f.mockReset());
  listSqlObjects.mockResolvedValue({ tables: [{ schema: 'public', name: 'users' }] });
  listMongoDatabases.mockResolvedValue(['shop']);
  listMongoCollections.mockResolvedValue(['people']);
  previewDataSource.mockResolvedValue(preview);
});
afterEach(cleanup);

describe('DataSourceDialog', () => {
  it('explains what is missing when there is no usable connection (a Redis one is not usable)', () => {
    renderDialog([redis]);
    expect(screen.getByText(/No usable database connection/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use these rows once' })).toBeDisabled();
  });

  it('builds a table source, previews it with the variables, and shows the rows', async () => {
    renderDialog([pg, redis]);
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['Shop PG (postgres)']);
    await waitFor(() => expect(listSqlObjects).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText('Table'), { target: { value: 'public.users' } });
    fireEvent.change(screen.getByLabelText(/^Columns/), { target: { value: 'id, email' } });
    fireEvent.change(screen.getByLabelText(/Filter \(after WHERE\)/), { target: { value: "env = '{{env}}'" } });
    fireEvent.change(screen.getByLabelText(/Sort \(after ORDER BY\)/), { target: { value: 'id' } });
    fireEvent.change(screen.getByLabelText(/Rows/), { target: { value: '5000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByRole('status', { name: '' })).toBeDefined();
    await screen.findByText('a@x.test');
    expect(previewDataSource).toHaveBeenCalledWith(
      { type: 'database', connectionId: 'pg', mode: 'table', limit: 1000, table: 'users', schema: 'public', columns: ['id', 'email'], where: "env = '{{env}}'", orderBy: 'id' },
      pg, { env: 'prod' }, false,
    );
    expect(screen.getByText(/2 rows, 2 columns/)).toBeInTheDocument();
  });

  it('builds a SQL query source', async () => {
    renderDialog([pg]);
    fireEvent.click(screen.getByRole('tab', { name: 'Query' }));
    fireEvent.change(screen.getByLabelText(/SQL \(one SELECT/), { target: { value: 'SELECT id FROM users' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(previewDataSource).toHaveBeenCalled());
    expect(previewDataSource.mock.calls[0][0]).toEqual({ type: 'database', connectionId: 'pg', mode: 'query', limit: 100, sql: 'SELECT id FROM users' });
  });

  it('offers collection and aggregation for MongoDB, with the databases and collections it lists', async () => {
    renderDialog([mo]);
    expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['Collection', 'Aggregation']);
    await waitFor(() => expect(listMongoDatabases).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText(/^Database/), { target: { value: 'shop' } });
    await waitFor(() => expect(listMongoCollections).toHaveBeenCalledWith(undefined, 'shop', 'mo', undefined, [mo]));
    fireEvent.change(screen.getByLabelText('Collection'), { target: { value: 'people' } });
    fireEvent.change(screen.getByLabelText(/Filter \(JSON\)/), { target: { value: '{"age":{"$gte":30}}' } });
    fireEvent.change(screen.getByLabelText(/^Fields/), { target: { value: 'name, address.city' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(previewDataSource).toHaveBeenCalled());
    expect(previewDataSource.mock.calls[0][0]).toEqual({
      type: 'database', connectionId: 'mo', mode: 'collection', limit: 100, collection: 'people', database: 'shop', filter: '{"age":{"$gte":30}}', columns: ['name', 'address.city'],
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Aggregation' }));
    fireEvent.change(screen.getByLabelText(/Aggregation pipeline/), { target: { value: '[{"$match":{}}]' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(previewDataSource).toHaveBeenCalledTimes(2));
    expect(previewDataSource.mock.calls[1][0]).toMatchObject({ mode: 'query', collection: 'people', pipeline: '[{"$match":{}}]' });
  });

  it('copies every row once as a JSON file (reading them with full = true)', async () => {
    renderDialog([pg]);
    fireEvent.change(screen.getByLabelText('Table'), { target: { value: 'users' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use these rows once' }));
    await waitFor(() => expect(onUseOnce).toHaveBeenCalled());
    expect(previewDataSource.mock.calls[0][3]).toBe(true);
    const [file, source] = onUseOnce.mock.calls[0];
    expect(file.name).toBe('database-rows.json');
    expect(JSON.parse(await file.text())).toEqual(rows);
    expect(source).toMatchObject({ mode: 'table', table: 'users' });
  });

  it('refuses to use a source that returns no rows', async () => {
    previewDataSource.mockResolvedValue({ columns: [], rows: [], total: 0, truncated: false });
    renderDialog([pg]);
    fireEvent.change(screen.getByLabelText('Table'), { target: { value: 'users' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use these rows once' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('returned no rows');
    expect(onUseOnce).not.toHaveBeenCalled();
  });

  it('keeps the source to read at every run, with the preview it checked', async () => {
    renderDialog([pg]);
    fireEvent.change(screen.getByLabelText('Table'), { target: { value: 'users' } });
    fireEvent.click(screen.getByRole('button', { name: 'Read at every run' }));
    await waitFor(() => expect(onUseLive).toHaveBeenCalled());
    expect(onUseLive.mock.calls[0][0]).toMatchObject({ type: 'database', connectionId: 'pg', mode: 'table', table: 'users' });
    expect(onUseLive.mock.calls[0][1]).toEqual(preview);
  });

  it('shows the reason when the database refuses, and keeps going when the listing fails', async () => {
    listSqlObjects.mockRejectedValue(new Error('connection refused'));
    previewDataSource.mockRejectedValue(new Error('permission denied for table users'));
    renderDialog([pg]);
    expect(await screen.findByText(/Could not list what the connection holds \(connection refused\)/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Table'), { target: { value: 'users' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('permission denied');
    expect(onUseLive).not.toHaveBeenCalled();
  });

  it('says when the source has more rows than the limit', async () => {
    previewDataSource.mockResolvedValue({ ...preview, truncated: true });
    renderDialog([pg]);
    fireEvent.change(screen.getByLabelText('Table'), { target: { value: 'users' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByText(/there are more than the limit/)).toBeInTheDocument();
  });

  it('opens on the source being edited', async () => {
    renderDialog([pg, mo], { initial: { type: 'database', connectionId: 'mo', mode: 'collection', collection: 'people', database: 'shop', limit: 20 } });
    expect((screen.getByLabelText('Connection') as HTMLSelectElement).value).toBe('mo');
    expect((screen.getByLabelText('Collection') as HTMLInputElement).value).toBe('people');
    expect((screen.getByLabelText(/Rows/) as HTMLInputElement).value).toBe('20');
  });

  it('re-reads the source when it was edited after the preview, and refuses an empty one', async () => {
    renderDialog([pg]);
    fireEvent.click(screen.getByRole('tab', { name: 'Query' }));
    fireEvent.change(screen.getByLabelText(/SQL \(one SELECT/), { target: { value: 'SELECT id FROM users' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByText('a@x.test');
    fireEvent.change(screen.getByLabelText(/SQL \(one SELECT/), { target: { value: 'SELECT id, email FROM users' } });
    fireEvent.click(screen.getByRole('button', { name: 'Read at every run' }));
    await waitFor(() => expect(onUseLive).toHaveBeenCalled());
    expect(previewDataSource).toHaveBeenCalledTimes(2);
    expect(onUseLive.mock.calls[0][0].sql).toBe('SELECT id, email FROM users');
    onUseLive.mockReset();
    previewDataSource.mockResolvedValue({ columns: [], rows: [], total: 0, truncated: false });
    fireEvent.change(screen.getByLabelText(/SQL \(one SELECT/), { target: { value: 'SELECT id FROM users WHERE false' } });
    fireEvent.click(screen.getByRole('button', { name: 'Read at every run' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('returned no rows');
    expect(onUseLive).not.toHaveBeenCalled();
  });

  it('does not rebind a source to another connection when its own was deleted', () => {
    renderDialog([pg], { initial: { type: 'database', connectionId: 'gone', mode: 'table', table: 'users' } });
    expect((screen.getByLabelText('Connection') as HTMLSelectElement).value).toBe('');
    expect(screen.getByText(/no longer exists/)).toBeInTheDocument();
  });
});
