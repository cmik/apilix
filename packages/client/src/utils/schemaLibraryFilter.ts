import type { ResponseSchema } from '../types';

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

/** The property names a schema describes (and the schemas it `$ref`s by name), lower-cased. Bounded: a schema is user data. */
export function schemaKeywords(schema: unknown): string {
  const words: string[] = [];
  let nodes = 0;
  const walk = (node: unknown, depth: number) => {
    if (!node || typeof node !== 'object' || depth > MAX_DEPTH || nodes++ > MAX_NODES) return;
    if (Array.isArray(node)) { for (const n of node) walk(n, depth + 1); return; }
    const obj = node as Record<string, unknown>;
    const props = obj.properties;
    if (props && typeof props === 'object' && !Array.isArray(props)) {
      for (const [k, v] of Object.entries(props as Record<string, unknown>)) { words.push(k.toLowerCase()); walk(v, depth + 1); }
    }
    if (typeof obj.$ref === 'string') words.push(obj.$ref.toLowerCase());
    for (const k of ['items', 'allOf', 'anyOf', 'oneOf', 'additionalProperties', 'not']) walk(obj[k], depth + 1);
  };
  walk(schema, 0);
  return words.join(' ');
}

/**
 * The schemas to list: search on name, description and property names, then source and usage, then the sort.
 * `usageCount` is the number of requests linking to each schema id.
 */
export function filterSchemas(
  schemas: ResponseSchema[],
  filters: SchemaLibraryFilters,
  usageCount: ReadonlyMap<string, number>,
): ResponseSchema[] {
  const q = filters.query.trim().toLowerCase();
  const used = (s: ResponseSchema) => (usageCount.get(s.id) ?? 0) > 0;
  const list = schemas.filter(s => {
    if (filters.source !== 'all' && (s.source ?? 'manual') !== filters.source) return false;
    if (filters.usage === 'used' && !used(s)) return false;
    if (filters.usage === 'unused' && used(s)) return false;
    if (!q) return true;
    return s.name.toLowerCase().includes(q) || (s.description ?? '').toLowerCase().includes(q) || schemaKeywords(s.schema).includes(q);
  });
  const byName = (a: ResponseSchema, b: ResponseSchema) => a.name.localeCompare(b.name);
  const time = (s: ResponseSchema) => { const t = Date.parse(s.updatedAt ?? s.createdAt ?? ''); return Number.isNaN(t) ? 0 : t; };
  return [...list].sort(
    filters.sort === 'updated' ? (a, b) => time(b) - time(a) || byName(a, b)
      : filters.sort === 'usage' ? (a, b) => (usageCount.get(b.id) ?? 0) - (usageCount.get(a.id) ?? 0) || byName(a, b)
        : byName,
  );
}

/** Links per schema id, in one pass over the collections. */
export function countSchemaUsage(
  collections: Array<{ item: Array<{ request?: { apilix?: { schemaLinks?: Array<{ schemaId: string }> } }; item?: unknown[] }> }>,
): Map<string, number> {
  const counts = new Map<string, number>();
  const walk = (items: unknown[] | undefined) => {
    for (const raw of items ?? []) {
      const it = raw as { request?: { apilix?: { schemaLinks?: Array<{ schemaId: string }> } }; item?: unknown[] };
      for (const l of it.request?.apilix?.schemaLinks ?? []) counts.set(l.schemaId, (counts.get(l.schemaId) ?? 0) + 1);
      if (it.item) walk(it.item);
    }
  };
  for (const c of collections) walk(c.item);
  return counts;
}
