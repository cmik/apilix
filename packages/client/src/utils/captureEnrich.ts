/**
 * Optional extras for an import from the capture: assertions and response schemas built from the responses that
 * were captured. Values are never copied (types, formats and fields only), so nothing secret ends up in the collection.
 */
import { suggestAssertions, withItemAssertions } from './itemAssertions';
import { opaqueShape } from './captureVariables';
import { normalizeMethod } from './captureConvert';
import type { CaptureEntry, CollectionItem } from '../types';

const MAX_BODY = 1_000_000;
const MAX_GROUPS = 50;
const MAX_SAMPLES = 20;

function usableBody(entry: CaptureEntry): string | null {
  const body = entry.responseBody;
  if (entry.state !== 'complete' || entry.status === undefined || !body || body.length > MAX_BODY) return null;
  try {
    const data = JSON.parse(body);
    return data !== null && typeof data === 'object' ? body : null;
  } catch { return null; }
}

/** Declarative assertions from one captured response (status, content type, time limit, field types). */
export function withCapturedAssertions(item: CollectionItem, entry: CaptureEntry): CollectionItem {
  if (entry.state !== 'complete' || entry.status === undefined) return item;
  const found = suggestAssertions({
    status: entry.status,
    headers: entry.responseHeaders,
    body: entry.responseBody ?? undefined,
    responseTime: entry.duration,
  });
  return found.length ? withItemAssertions(item, found) : item;
}

export interface SchemaGroup {
  /** Stable key: method, path with identifiers folded, status. */
  key: string;
  name: string;
  status: number;
  entryIds: string[];
  bodies: string[];
}

function foldedPath(url: string): string {
  try {
    const u = new URL(url);
    return '/' + u.pathname.split('/').filter(Boolean).map(seg => {
      let v = seg;
      try { v = decodeURIComponent(seg); } catch { /* keep */ }
      return opaqueShape(v) === 'uuid' || /^[0-9]{4,}$/.test(v) || opaqueShape(v) ? '{id}' : seg;
    }).join('/');
  } catch { return url.slice(0, 80); }
}

/** JSON responses grouped by endpoint and status, so repeated calls feed one schema. */
export function schemaGroups(entries: CaptureEntry[]): SchemaGroup[] {
  const groups = new Map<string, SchemaGroup>();
  for (const e of [...entries].sort((a, b) => a.timestamp - b.timestamp)) {
    const body = usableBody(e);
    if (!body || e.status === undefined) continue;
    const method = normalizeMethod(e.method);
    const path = foldedPath(e.url);
    const key = `${method} ${path} ${e.status}`;
    let g = groups.get(key);
    if (!g) {
      if (groups.size >= MAX_GROUPS) continue;
      g = { key, name: key, status: e.status, entryIds: [], bodies: [] };
      groups.set(key, g);
    }
    g.entryIds.push(e.id);
    if (g.bodies.length < MAX_SAMPLES) g.bodies.push(body);
  }
  return [...groups.values()];
}
