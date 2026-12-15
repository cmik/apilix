import { readAssertions, sanitizeAssertions, sanitizeAssertion, describeAssertion, parsePath, OPS } from '@apilix/core/assertions';
import { detectFormatName } from '@apilix/core/schema-rules';
import { xmlToObject, looksLikeXml } from '@apilix/core/xml-object';
import { schemaStatus } from './responseSchemas';
import type { CollectionItem, DeclarativeAssertion } from '../types';

export { sanitizeAssertion, describeAssertion, parsePath, OPS };

export type AssertionType = DeclarativeAssertion['type'];

/** Own assertions of a request (`item.apilix.assertions`), cleaned. */
export function itemAssertions(item: CollectionItem | null | undefined): DeclarativeAssertion[] {
  return item ? (readAssertions(item) as DeclarativeAssertion[]) : [];
}

/** The item with its assertions replaced; the `apilix` key is dropped when nothing is left in it. */
export function withItemAssertions(item: CollectionItem, assertions: DeclarativeAssertion[]): CollectionItem {
  const clean = sanitizeAssertions(assertions) as DeclarativeAssertion[];
  const { assertions: _old, ...rest } = item.apilix ?? {};
  const apilix = clean.length > 0 ? { ...rest, assertions: clean } : rest;
  const { apilix: _ext, ...withoutExt } = item;
  return Object.keys(apilix).length > 0 ? { ...withoutExt, apilix } : withoutExt;
}

/** The tree with the assertions of the request `id` replaced. Same tree when the id is not found. */
export function setItemAssertionsInTree(items: CollectionItem[], id: string, assertions: DeclarativeAssertion[]): CollectionItem[] {
  let changed = false;
  const walk = (nodes: CollectionItem[]): CollectionItem[] => nodes.map(node => {
    if (node.id === id && !node.item) { changed = true; return withItemAssertions(node, assertions); }
    if (node.item) {
      const next = walk(node.item);
      return next === node.item ? node : { ...node, item: next };
    }
    return node;
  });
  const out = walk(items);
  return changed ? out : items;
}

// ─── Suggestions from a response ─────────────────────────────────────────────

const MAX_SUGGESTIONS = 25;

interface ResponseLike {
  status: number;
  protocol?: string;
  error?: unknown;
  headers?: Record<string, string>;
  body?: string;
  responseTime?: number;
}

function jsonTypeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/**
 * Assertions that describe a response without pinning volatile values: its status, content type, a time limit with
 * room to spare, and for a JSON body the type of each field (and the format of recognised strings), one level into
 * nested objects. Values are never copied, so nothing secret ends up in the collection.
 * A database result is checked as status 200 (its own status is 2200), and an XML body as the object it converts to.
 */
export function suggestAssertions(response: ResponseLike): DeclarativeAssertion[] {
  // A database result cut at the size limit is not checked by the engine: nothing to suggest from it.
  const status = schemaStatus(response);
  if (status === null && response.protocol && response.protocol !== 'http' && response.protocol !== 'grpc') return [];
  const out: DeclarativeAssertion[] = [{ type: 'status', op: 'equals', value: String(status ?? response.status) }];
  const contentType = Object.entries(response.headers ?? {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1];
  if (contentType) {
    const main = contentType.split(';')[0].trim();
    if (main) out.push({ type: 'header', op: 'contains', name: 'content-type', value: main });
  }
  if (typeof response.responseTime === 'number' && response.responseTime > 0) {
    // 3x what was seen, rounded up to a round number: a guard against a collapse, not a benchmark
    const limit = Math.max(500, Math.ceil((response.responseTime * 3) / 500) * 500);
    out.push({ type: 'time', op: 'lt', value: String(limit) });
  }
  let data: unknown;
  try { data = JSON.parse(response.body ?? ''); } catch {
    const xml = looksLikeXml(response.body) ? xmlToObject(response.body as string) : null;
    if (!xml || !xml.ok) return out;
    data = xml.data;
  }

  const describe = (value: unknown, path: string, depth: number) => {
    if (out.length >= MAX_SUGGESTIONS) return;
    const type = jsonTypeOf(value);
    out.push({ type: 'json', op: 'type', path, value: type });
    if (typeof value === 'string') {
      const format = detectFormatName(value.slice(0, 1000));
      if (format) out.push({ type: 'json', op: 'format', path, value: format });
    } else if (Array.isArray(value) && value.length > 0) {
      out.push({ type: 'json', op: 'length-gt', path, value: '0' });
    } else if (type === 'object' && depth < 1) {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) describe(v, `${path}.${k}`, depth + 1);
      }
    }
  };
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) describe(v, k, 0);
    }
  } else {
    describe(data, '$', 1);
  }
  return out.slice(0, MAX_SUGGESTIONS);
}
