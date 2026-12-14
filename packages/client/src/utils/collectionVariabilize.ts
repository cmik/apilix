/** Variabilize a collection that is already imported: the same review as for a capture, on its saved requests. */
import { applyVariables, type Candidate } from './captureVariables';
import type { CaptureEntry, CollectionItem } from '../types';

const MAX_REQUESTS = 500;

function isHttp(item: CollectionItem): boolean {
  const r = item.request;
  if (!r) return false;
  const t = r.requestType;
  return (!t || t === 'http') && !['GRPC', 'MONGO', 'WS'].includes(String(r.method).toUpperCase());
}

export function httpRequests(items: CollectionItem[], out: CollectionItem[] = []): CollectionItem[] {
  for (const it of items) {
    if (out.length >= MAX_REQUESTS) break;
    if (it.item) httpRequests(it.item, out);
    else if (isHttp(it)) out.push(it);
  }
  return out;
}

/** The saved requests as capture entries (no responses), so the same detection can run on them. */
export function requestsToEntries(requests: CollectionItem[]): CaptureEntry[] {
  return requests.map((it, i) => {
    const req = it.request!;
    const url = typeof req.url === 'string' ? req.url : req.url?.raw ?? '';
    const headers: Record<string, string> = {};
    for (const h of req.header ?? []) if (!h.disabled && h.key) headers[h.key] = h.value;
    let body: string | undefined;
    if (req.body?.mode === 'raw') body = req.body.raw;
    else if (req.body?.mode === 'urlencoded') {
      body = (req.body.urlencoded ?? []).filter(p => !p.disabled).map(p => `${encodeURIComponent(p.key)}=${encodeURIComponent(p.value)}`).join('&');
      headers['content-type'] ??= 'application/x-www-form-urlencoded';
    }
    return { id: it.id ?? `r${i}`, timestamp: i, method: String(req.method || 'GET'), url, requestHeaders: headers, requestBody: body, state: 'complete', selected: true } as CaptureEntry;
  });
}

/** `tree` with the chosen values replaced in its requests (by id), and the values for the environment. */
export function variabilizeTree(tree: CollectionItem[], chosen: Candidate[]): { tree: CollectionItem[]; envValues: Array<{ key: string; value: string; secret: boolean }>; changed: CollectionItem[] } {
  const requests = httpRequests(tree);
  const entries = requestsToEntries(requests);
  // Saved requests have no response to read a value from
  const noCapture = chosen.map(c => (c.mode === 'capture' ? { ...c, mode: 'env' as const, source: undefined } : c));
  const applied = applyVariables(entries, requests, noCapture, { keepNames: true });
  const byId = new Map<string, CollectionItem>();
  const changed: CollectionItem[] = [];
  requests.forEach((orig, i) => {
    const next = applied.items[i];
    if (orig.id && JSON.stringify(next) !== JSON.stringify(orig)) { byId.set(orig.id, next); changed.push(next); }
  });
  const walk = (items: CollectionItem[]): CollectionItem[] => items.map(it => (it.item ? { ...it, item: walk(it.item) } : (it.id && byId.get(it.id)) || it));
  return { tree: walk(tree), envValues: applied.envValues, changed };
}
