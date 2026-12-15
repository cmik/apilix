import type { ResponseSchema } from '../types';
import { schemasUsedByItems } from './responseSchemas';

export type SchemaSourceFilter = 'all' | 'manual' | 'inferred';
export type SchemaUsageFilter = 'all' | 'used' | 'unused';
export type SchemaSort = 'name' | 'updated' | 'usage';

export interface SchemaLibraryFilters {
  query: string;
  source: SchemaSourceFilter;
  usage: SchemaUsageFilter;
  sort: SchemaSort;
}

export const DEFAULT_SCHEMA_FILTERS: SchemaLibraryFilters = { query: '', source: 'all', usage: 'all', sort: 'name' };

export function hasActiveSchemaFilters(f: SchemaLibraryFilters): boolean {
  return f.query.trim() !== '' || f.source !== 'all' || f.usage !== 'all';
}

const MAX_NODES = 2000;
const MAX_DEPTH = 20;

const keywordCache = new WeakMap<object, string[]>();

/**
 * The property names a schema describes and the schemas it `$ref`s by name, lower-cased. The walk follows every
 * key (`$defs`, `if/then`, `patternProperties`...), is bounded in depth and node count, and is cached per schema object.
 */
export function schemaKeywords(schema: unknown): string[] {
  if (schema && typeof schema === 'object') { const hit = keywordCache.get(schema); if (hit) return hit; }
  const words: string[] = [];
  let nodes = 0;
  const walk = (node: unknown, depth: number, inProperties: boolean) => {
    if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return;
    if (Array.isArray(node)) { for (const n of node) { if (nodes++ > MAX_NODES) return; walk(n, depth + 1, false); } return; }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (nodes++ > MAX_NODES) return;
      if (inProperties) words.push(k.toLowerCase());
      else if (k === '$ref' && typeof v === 'string' && !v.startsWith('#')) words.push(v.toLowerCase());
      // the values of "properties" are named by their keys; any other key is walked as a schema keyword
      walk(v, depth + 1, !inProperties && k === 'properties');
    }
  };
  walk(schema, 0, false);
  if (schema && typeof schema === 'object') keywordCache.set(schema, words);
  return words;
}

/**
 * The schemas to list: search on name, description and property names, then source and usage, then the sort.
 * `usageCount` is the number of requests linking to each schema id; `inUse` the ids something depends on (see `schemasInUse`).
 */
export function filterSchemas(
  schemas: ResponseSchema[],
  filters: SchemaLibraryFilters,
  usageCount: ReadonlyMap<string, number>,
  inUse: ReadonlySet<string> = new Set(usageCount.keys()),
): ResponseSchema[] {
  const q = filters.query.trim().toLowerCase();
  const used = (s: ResponseSchema) => inUse.has(s.id);
  const list = schemas.filter(s => {
    if (filters.source !== 'all' && (s.source ?? 'manual') !== filters.source) return false;
    if (filters.usage === 'used' && !used(s)) return false;
    if (filters.usage === 'unused' && used(s)) return false;
    if (!q) return true;
    return s.name.toLowerCase().includes(q) || (s.description ?? '').toLowerCase().includes(q) || schemaKeywords(s.schema).some(w => w.includes(q));
  });
  const byName = (a: ResponseSchema, b: ResponseSchema) => a.name.localeCompare(b.name);
  const time = (s: ResponseSchema) => { const t = Date.parse(s.updatedAt ?? s.createdAt ?? ''); return Number.isNaN(t) ? 0 : t; };
  return [...list].sort(
    filters.sort === 'updated' ? (a, b) => time(b) - time(a) || byName(a, b)
      : filters.sort === 'usage' ? (a, b) => (usageCount.get(b.id) ?? 0) - (usageCount.get(a.id) ?? 0) || byName(a, b)
        : byName,
  );
}

/** Links per schema id, in one pass over the collections (same rule as `findSchemaUsage`: items without an id are skipped). */
export function countSchemaUsage(collections: Array<{ item: unknown[] }>): Map<string, number> {
  const counts = new Map<string, number>();
  const walk = (items: unknown) => {
    if (!Array.isArray(items)) return;
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const it = raw as { id?: string; request?: { apilix?: { schemaLinks?: unknown } }; item?: unknown };
      const links = it.request?.apilix?.schemaLinks;
      if (it.id && Array.isArray(links)) {
        for (const l of links) {
          const id = (l as { schemaId?: unknown } | null)?.schemaId;
          if (typeof id === 'string') counts.set(id, (counts.get(id) ?? 0) + 1);
        }
      }
      walk(it.item);
    }
  };
  for (const c of collections) walk(c.item);
  return counts;
}

/**
 * Ids of the schemas something depends on: linked from a request, named in a `matchSchema('Name')` script call,
 * or `$ref`'d (by name) by one of those. A schema outside this set can be deleted without breaking anything.
 */
export function schemasInUse(
  collections: Array<{ item: unknown[]; event?: unknown[] }>,
  schemas: ResponseSchema[],
): Set<string> {
  const out = new Set<string>();
  for (const c of collections) {
    for (const u of schemasUsedByItems(c.item as never, schemas, c.event as never)) out.add(u.id);
  }
  return out;
}
