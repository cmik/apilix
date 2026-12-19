import { useEffect, useMemo, useRef, useState } from 'react';
import { listMongoCollections, listMongoDatabases, listSqlObjects, previewDataSource, type DataSourcePreview } from '../api';
import type { DatabaseConnection, DataSource } from '../types';

const SUPPORTED = ['postgres', 'mysql', 'sqlite', 'mongodb'];
export const isDataSourceConnection = (c: DatabaseConnection) => SUPPORTED.includes(c.type);

interface Props {
  databases: DatabaseConnection[];
  /** Values for `{{variables}}` in the source and in the connection (active environment, collection, globals). */
  variables: Record<string, string>;
  /** Editing a source already set. */
  initial?: DataSource | null;
  /** One-off copy of the rows now, as a JSON file for the run (the same as choosing a file). */
  onUseOnce: (file: File, source: DataSource) => void;
  /** Read the source again at every run. */
  onUseLive: (source: DataSource, preview: DataSourcePreview) => void;
  onClose: () => void;
}

type Mode = DataSource['mode'];
const input = 'w-full bg-slate-800 border border-slate-600 rounded px-2 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-orange-500';
const area = `${input} font-mono`;
const label = 'text-xs text-slate-400 font-medium';
const clip = (s: string, n = 60) => (s.length > n ? `${s.slice(0, n)}…` : s);
const columnsOf = (text: string) => text.split(',').map(c => c.trim()).filter(Boolean);

/**
 * A Runner data set read from a database connection of the workspace: a table, a collection or a query. The connection
 * holds the credentials; this only names it. Everything is read-only. Check it with "Preview", then either copy the rows
 * once (like choosing a file) or read the source again at every run.
 */
export default function DataSourceDialog({ databases, variables, initial, onUseOnce, onUseLive, onClose }: Props) {
  const connections = useMemo(() => databases.filter(isDataSourceConnection), [databases]);
  // A source whose connection was deleted opens with no connection selected: saving must not quietly bind it to another database.
  const missingConnection = !!initial?.connectionId && !connections.some(c => c._id === initial.connectionId);
  const [connectionId, setConnectionId] = useState(missingConnection ? '' : initial?.connectionId || connections[0]?._id || '');
  const connection = connections.find(c => c._id === connectionId);
  const isMongo = connection?.type === 'mongodb';

  const [mode, setMode] = useState<Mode>(initial?.mode ?? (isMongo ? 'collection' : 'table'));
  const [table, setTable] = useState(initial?.table ? `${initial.schema ? `${initial.schema}.` : ''}${initial.table}` : '');
  const [columns, setColumns] = useState(initial?.columns?.join(', ') ?? '');
  const [where, setWhere] = useState(initial?.where ?? '');
  const [orderBy, setOrderBy] = useState(initial?.orderBy ?? '');
  const [database, setDatabase] = useState(initial?.database ?? '');
  const [collection, setCollection] = useState(initial?.collection ?? '');
  const [filter, setFilter] = useState(initial?.filter ?? '');
  const [sort, setSort] = useState(initial?.sort ?? '');
  const [sql, setSql] = useState(initial?.sql ?? '');
  const [pipeline, setPipeline] = useState(initial?.pipeline ?? '');
  const [limit, setLimit] = useState(String(initial?.limit ?? 100));

  const [tables, setTables] = useState<{ schema?: string; name: string }[]>([]);
  const [tableColumns, setTableColumns] = useState<string[]>([]);
  const [databaseNames, setDatabaseNames] = useState<string[]>([]);
  const [collectionNames, setCollectionNames] = useState<string[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  // The preview and the source it was read with: "Read at every run" only trusts a preview of the source as it is now.
  const [preview, setPreview] = useState<DataSourcePreview | null>(null);
  const previewKey = useRef('');
  const previewSeq = useRef(0);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // A mode that does not exist for this kind of connection falls back to the first one that does.
  const modes: Mode[] = isMongo ? ['collection', 'query'] : ['table', 'query'];
  const activeMode: Mode = modes.includes(mode) ? mode : modes[0];

  // What the connection offers (tables or databases), to pick from. Free text still works when listing is not possible.
  useEffect(() => {
    setListError(null);
    setTables([]); setDatabaseNames([]); setCollectionNames([]);
    if (!connection) return;
    let cancelled = false;
    (async () => {
      try {
        if (connection.type === 'mongodb') {
          const dbs = await listMongoDatabases(undefined, connection._id, undefined, databases);
          if (!cancelled) setDatabaseNames(dbs);
        } else {
          const out = await listSqlObjects(connection, variables);
          if (!cancelled) setTables(out.tables ?? []);
        }
      } catch (e) {
        if (!cancelled) setListError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { cancelled = true; };
    // `variables` and `databases` only matter when the connection changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId]);

  const [schemaName, tableName] = useMemo(() => {
    const i = table.lastIndexOf('.');
    return i < 0 ? [undefined, table.trim()] : [table.slice(0, i).trim() || undefined, table.slice(i + 1).trim()];
  }, [table]);

  useEffect(() => {
    setTableColumns([]);
    if (!connection || isMongo || activeMode !== 'table' || !tableName || !tables.some(t => t.name === tableName)) return;
    let cancelled = false;
    listSqlObjects(connection, variables, { table: tableName, ...(schemaName ? { schema: schemaName } : {}) })
      .then(out => { if (!cancelled) setTableColumns(out.columns ?? []); })
      .catch(() => { /* the free text field still works */ });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tableName, schemaName, tables.length, connectionId, activeMode]);

  useEffect(() => {
    setCollectionNames([]);
    if (!connection || !isMongo) return;
    const db = database.trim();
    if (!db) return;
    let cancelled = false;
    listMongoCollections(undefined, db, connection._id, undefined, databases)
      .then(c => { if (!cancelled) setCollectionNames(c); })
      .catch(() => { /* free text */ });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [database, connectionId]);

  function build(): DataSource | null {
    if (!connection) return null;
    const n = Number(limit);
    const source: DataSource = { type: 'database', connectionId: connection._id, mode: activeMode, limit: Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 1000) : 100 };
    const cols = columnsOf(columns);
    if (activeMode === 'table') {
      Object.assign(source, { table: tableName, ...(schemaName ? { schema: schemaName } : {}), ...(cols.length ? { columns: cols } : {}), ...(where.trim() ? { where } : {}), ...(orderBy.trim() ? { orderBy } : {}) });
    } else if (activeMode === 'collection') {
      Object.assign(source, { collection: collection.trim(), ...(database.trim() ? { database: database.trim() } : {}), ...(filter.trim() ? { filter } : {}), ...(sort.trim() ? { sort } : {}), ...(cols.length ? { columns: cols } : {}) });
    } else if (isMongo) {
      Object.assign(source, { collection: collection.trim(), ...(database.trim() ? { database: database.trim() } : {}), pipeline });
    } else {
      source.sql = sql;
    }
    return source;
  }

  async function runPreview(full = false): Promise<DataSourcePreview | null> {
    const source = build();
    if (!source || !connection) return null;
    const seq = ++previewSeq.current;
    const key = JSON.stringify(source);
    setBusy(true);
    setPreviewError(null);
    try {
      const out = await previewDataSource(source, connection, variables, full);
      if (seq !== previewSeq.current || key !== JSON.stringify(build())) return null; // the source changed while reading
      if (!full) { setPreview(out); previewKey.current = key; }
      return out;
    } catch (e) {
      if (seq !== previewSeq.current) return null;
      setPreview(null);
      setPreviewError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      if (seq === previewSeq.current) setBusy(false);
    }
  }

  async function useLive() {
    const source = build();
    if (!source) return;
    const out = preview && previewKey.current === JSON.stringify(source) ? preview : await runPreview();
    if (!out) return;
    if (out.rows.length === 0) { setPreviewError('The source returned no rows.'); return; }
    onUseLive(source, out);
  }

  async function useOnce() {
    const source = build();
    const out = await runPreview(true);
    if (!source || !out) return;
    if (out.rows.length === 0) { setPreviewError('The source returned no rows.'); return; }
    onUseOnce(new File([JSON.stringify(out.rows)], 'database-rows.json', { type: 'application/json' }), source);
  }

  const shownColumns = preview?.columns ?? [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div role="dialog" aria-label="Data set from a database" className="relative z-10 bg-slate-900 border border-slate-700 rounded-lg shadow-2xl w-full max-w-3xl mx-4 flex flex-col max-h-[90vh]">
        <div className="flex items-center justify-between px-5 py-3 border-b border-slate-700 shrink-0">
          <h2 className="text-sm font-semibold text-slate-200">Data set from a database</h2>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-200 text-xl leading-none" aria-label="Close">×</button>
        </div>

        <div className="px-5 py-4 overflow-y-auto space-y-3">
          {connections.length === 0 ? (
            <p className="text-xs text-slate-400">No usable database connection. Add a PostgreSQL, MySQL, SQLite or MongoDB connection in the Database panel first: it holds the credentials this data set reads with.</p>
          ) : (
            <>
              {missingConnection && !connectionId && <p role="status" className="text-[11px] text-amber-400">The connection this data set used no longer exists. Choose another one.</p>}
              <div className="grid grid-cols-2 gap-3">
                <div className="flex flex-col gap-1">
                  <label className={label} htmlFor="ds-connection">Connection</label>
                  <select id="ds-connection" value={connectionId} onChange={e => { setConnectionId(e.target.value); setPreview(null); setPreviewError(null); }} className={input}>
                    {!connectionId && <option value="">Choose a connection…</option>}
                    {connections.map(c => <option key={c._id} value={c._id}>{c.name} ({c.type})</option>)}
                  </select>
                </div>
                <div className="flex flex-col gap-1">
                  <label className={label} htmlFor="ds-limit">Rows (1–1000)</label>
                  <input id="ds-limit" type="number" min={1} max={1000} value={limit} onChange={e => setLimit(e.target.value)} className={input} />
                </div>
              </div>

              <div role="tablist" aria-label="Kind of source" className="flex gap-1 border-b border-slate-800">
                {modes.map(m => (
                  <button key={m} role="tab" aria-selected={activeMode === m} onClick={() => { setMode(m); setPreview(null); }}
                    className={`px-3 py-1.5 text-xs -mb-px border-b-2 ${activeMode === m ? 'border-orange-500 text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'}`}>
                    {m === 'table' ? 'Table' : m === 'collection' ? 'Collection' : isMongo ? 'Aggregation' : 'Query'}
                  </button>
                ))}
              </div>
              {listError && <p role="status" className="text-[11px] text-amber-400">Could not list what the connection holds ({listError}). You can still type the names.</p>}

              {activeMode === 'table' && (
                <div className="space-y-2">
                  <div className="flex flex-col gap-1">
                    <label className={label} htmlFor="ds-table">Table</label>
                    <input id="ds-table" list="ds-tables" value={table} onChange={e => setTable(e.target.value)} placeholder="orders or public.orders" className={input} />
                    <datalist id="ds-tables">{tables.map(t => <option key={`${t.schema ?? ''}.${t.name}`} value={t.schema ? `${t.schema}.${t.name}` : t.name} />)}</datalist>
                  </div>
                  <div className="flex flex-col gap-1">
                    <label className={label} htmlFor="ds-columns">Columns <span className="text-slate-500 font-normal">(comma separated, empty = all){tableColumns.length ? `: ${tableColumns.join(', ')}` : ''}</span></label>
                    <input id="ds-columns" value={columns} onChange={e => setColumns(e.target.value)} placeholder="id, email" className={input} />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="flex flex-col gap-1">
                      <label className={label} htmlFor="ds-where">Filter (after WHERE)</label>
                      <input id="ds-where" value={where} onChange={e => setWhere(e.target.value)} placeholder="status = 'active'" className={area} />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className={label} htmlFor="ds-order">Sort (after ORDER BY)</label>
                      <input id="ds-order" value={orderBy} onChange={e => setOrderBy(e.target.value)} placeholder="id" className={area} />
                    </div>
                  </div>
                  <p className="text-[11px] text-slate-500">Without a sort, the database may return the rows in any order: set one if the order of the iterations matters.</p>
                </div>
              )}

              {isMongo && (
                <div className="grid grid-cols-2 gap-3">
                  <div className="flex flex-col gap-1">
                    <label className={label} htmlFor="ds-database">Database <span className="text-slate-500 font-normal">(empty = the connection's)</span></label>
                    <input id="ds-database" list="ds-databases" value={database} onChange={e => setDatabase(e.target.value)} className={input} />
                    <datalist id="ds-databases">{databaseNames.map(d => <option key={d} value={d} />)}</datalist>
                  </div>
                  <div className="flex flex-col gap-1">
                    <label className={label} htmlFor="ds-collection">Collection</label>
                    <input id="ds-collection" list="ds-collections" value={collection} onChange={e => setCollection(e.target.value)} className={input} />
                    <datalist id="ds-collections">{collectionNames.map(c => <option key={c} value={c} />)}</datalist>
                  </div>
                </div>
              )}
              {activeMode === 'collection' && (
                <div className="space-y-2">
                  <div className="grid grid-cols-2 gap-3">
                    <div className="flex flex-col gap-1">
                      <label className={label} htmlFor="ds-filter">Filter (JSON)</label>
                      <textarea id="ds-filter" rows={3} value={filter} onChange={e => setFilter(e.target.value)} placeholder='{ "status": "active" }' spellCheck={false} className={area} />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className={label} htmlFor="ds-sort">Sort (JSON)</label>
                      <textarea id="ds-sort" rows={3} value={sort} onChange={e => setSort(e.target.value)} placeholder='{ "name": 1 }' spellCheck={false} className={area} />
                    </div>
                  </div>
                  <div className="flex flex-col gap-1">
                    <label className={label} htmlFor="ds-fields">Fields <span className="text-slate-500 font-normal">(comma separated paths such as address.city; empty = every top-level field)</span></label>
                    <input id="ds-fields" value={columns} onChange={e => setColumns(e.target.value)} className={input} />
                  </div>
                </div>
              )}
              {activeMode === 'query' && isMongo && (
                <div className="flex flex-col gap-1">
                  <label className={label} htmlFor="ds-pipeline">Aggregation pipeline (JSON array, read-only: no $out, $merge, $where, $function)</label>
                  <textarea id="ds-pipeline" rows={5} value={pipeline} onChange={e => setPipeline(e.target.value)} placeholder='[{ "$match": { "active": true } }]' spellCheck={false} className={area} />
                </div>
              )}
              {activeMode === 'query' && !isMongo && (
                <div className="flex flex-col gap-1">
                  <label className={label} htmlFor="ds-sql">SQL (one SELECT, run read-only)</label>
                  <textarea id="ds-sql" rows={5} value={sql} onChange={e => setSql(e.target.value)} placeholder="SELECT id, email FROM users WHERE active" spellCheck={false} className={area} />
                </div>
              )}
              <p className="text-[11px] text-slate-500">
                <code>{'{{variables}}'}</code> in these fields are replaced with the active environment, collection and global values. Every value becomes text; an empty value (NULL) becomes an empty string.
              </p>

              <div className="flex items-center gap-2">
                <button onClick={() => { void runPreview(); }} disabled={busy} className="px-3 py-1.5 rounded bg-slate-700 border border-slate-600 text-xs text-slate-100 hover:bg-slate-600 disabled:opacity-40">
                  {busy ? 'Reading…' : 'Preview'}
                </button>
                {preview && (
                  <span role="status" className="text-xs text-slate-300">
                    {preview.total} row{preview.total === 1 ? '' : 's'}{preview.truncated ? ' (there are more than the limit)' : ''}, {preview.columns.length} column{preview.columns.length === 1 ? '' : 's'}
                  </span>
                )}
              </div>
              {previewError && <p role="alert" className="text-xs text-red-400 break-words">{previewError}</p>}
              {preview && preview.rows.length === 0 && <p className="text-xs text-amber-400">The source returned no rows: a run needs at least one.</p>}
              {preview && preview.rows.length > 0 && (
                <div className="overflow-x-auto border border-slate-700 rounded">
                  <table className="text-xs w-full">
                    <thead><tr className="bg-slate-800 text-slate-300">{shownColumns.map(c => <th key={c} className="px-2 py-1 text-left font-medium whitespace-nowrap">{c}</th>)}</tr></thead>
                    <tbody>
                      {preview.rows.slice(0, 8).map((r, i) => (
                        <tr key={i} className="border-t border-slate-800 text-slate-300">{shownColumns.map(c => <td key={c} className="px-2 py-1 whitespace-nowrap font-mono">{clip(r[c] ?? '')}</td>)}</tr>
                      ))}
                    </tbody>
                  </table>
                  {preview.total > 8 && <p className="text-xs text-slate-500 px-2 py-1">…and {preview.total - 8} more</p>}
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-3 border-t border-slate-700 shrink-0">
          <button onClick={onClose} className="px-3 py-1.5 rounded text-xs text-slate-300 hover:text-slate-100">Cancel</button>
          <button onClick={() => { void useOnce(); }} disabled={busy || !connection} className="px-3 py-1.5 rounded bg-slate-700 border border-slate-600 text-xs text-slate-100 hover:bg-slate-600 disabled:opacity-40"
            title="Copy the rows now, like choosing a file. They do not change afterwards.">
            Use these rows once
          </button>
          <button onClick={() => { void useLive(); }} disabled={busy || !connection} className="px-3 py-1.5 rounded bg-orange-600 hover:bg-orange-500 text-xs text-white disabled:opacity-40"
            title="Read the source again every time the collection runs.">
            Read at every run
          </button>
        </div>
      </div>
    </div>
  );
}
