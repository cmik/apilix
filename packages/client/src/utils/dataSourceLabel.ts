import type { DataSource } from '../types';

/** "orders", "shop.people", "SELECT id, email FROM…": a short label for a data source. */
export function describeDataSource(src: DataSource): string {
  if (src.mode === 'table') return [src.schema, src.table].filter(Boolean).join('.') || 'table';
  if (src.mode === 'collection') return [src.database, src.collection].filter(Boolean).join('.') || 'collection';
  const text = (src.sql || src.pipeline || '').replace(/\s+/g, ' ').trim();
  return text ? (text.length > 50 ? `${text.slice(0, 50)}…` : text) : 'query';
}
