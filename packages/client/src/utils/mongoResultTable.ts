import type { QueryResultTable } from '../types';

/** The table shows at most this many documents and columns; the JSON view has everything. */
export const MONGO_TABLE_MAX_ROWS = 1000;
export const MONGO_TABLE_MAX_COLUMNS = 50;
/** A body above this size (the engine stops at 10 MB) is not parsed again just to draw a table. */
const MAX_BODY_CHARS = 12 * 1024 * 1024;

export interface MongoResultTable extends QueryResultTable {
  /** Says what was left out of the table (rows or columns), when something was. */
  note?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The documents of a MongoDB response as a table: an array becomes one row per element, a single document (findOne,
 * insertOne, count…) one row. Columns are the keys of the documents, in order of appearance. Nothing for a scalar,
 * an empty result, or a body that is not complete JSON (a result cut at the size limit).
 */
export function mongoResultTable(body: string | undefined | null): MongoResultTable | null {
  if (!body || body.length > MAX_BODY_CHARS) return null;
  let payload: unknown;
  try { payload = JSON.parse(body); } catch { return null; }

  const documents: unknown[] = Array.isArray(payload) ? payload : (isPlainObject(payload) ? [payload] : []);
  if (documents.length === 0) return null;

  const total = documents.length;
  const kept = documents.slice(0, MONGO_TABLE_MAX_ROWS);
  // scalars (a distinct result) go to a "value" column; next to real documents, to "(value)" so a field named value is not mixed up
  const scalarColumn = kept.some(isPlainObject) ? '(value)' : 'value';
  const rows = kept.map((doc): Record<string, unknown> => (isPlainObject(doc) ? doc : { [scalarColumn]: doc }));

  const seen = new Set<string>();
  for (const row of rows) for (const key of Object.keys(row)) seen.add(key);
  const allColumns = [...seen];
  const columns = allColumns.slice(0, MONGO_TABLE_MAX_COLUMNS);

  const notes: string[] = [];
  if (total > kept.length) notes.push(`first ${kept.length} of ${total} documents`);
  if (allColumns.length > columns.length) notes.push(`first ${columns.length} of ${allColumns.length} columns`);
  return { columns, rows, rowCount: total, ...(notes.length ? { note: `Showing the ${notes.join(' and the ')}. The JSON view has everything.` } : {}) };
}
