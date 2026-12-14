import type { CaptureEntry, CollectionBody, CollectionItem } from '../types';

export function normalizeMethod(method?: string): string {
  return String(method || 'GET').trim().toUpperCase();
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; }
}

/** Turn one captured request into a collection request (headers, query, body as sent; the cookie header is dropped). */
export function entryToCollectionItem(entry: CaptureEntry, id: string): CollectionItem {
  let parsedUrl: URL | null = null;
  try { parsedUrl = new URL(entry.url); } catch (_) { /* keep the raw text */ }

  const headers = Object.entries(entry.requestHeaders ?? {})
    .filter(([k]) => !k.startsWith(':') && k.toLowerCase() !== 'cookie')
    .map(([key, value]) => ({ key, value }));

  let body: CollectionBody | undefined;
  if (entry.requestBody) {
    const ct = (entry.requestHeaders?.['content-type'] ?? entry.requestHeaders?.['Content-Type'] ?? '').toLowerCase();
    if (ct.includes('application/json')) {
      body = { mode: 'raw', raw: entry.requestBody, options: { raw: { language: 'json' } } };
    } else if (ct.includes('application/x-www-form-urlencoded')) {
      const pairs = entry.requestBody.split('&').map(p => {
        const [k, ...v] = p.split('=');
        return { key: safeDecode(k ?? ''), value: safeDecode(v.join('=')) };
      });
      body = { mode: 'urlencoded', urlencoded: pairs };
    } else {
      body = { mode: 'raw', raw: entry.requestBody };
    }
  }

  const rawUrl = parsedUrl ? parsedUrl.pathname + (parsedUrl.search || '') : entry.url;
  const host = parsedUrl ? parsedUrl.hostname.split('.') : [];
  const port = parsedUrl?.port || undefined;
  const pathSegs = parsedUrl ? parsedUrl.pathname.replace(/^\//, '').split('/') : [];
  const querySegs = parsedUrl
    ? Array.from(parsedUrl.searchParams.entries()).map(([key, value]) => ({ key, value }))
    : [];

  return {
    id,
    name: `${normalizeMethod(entry.method)} ${rawUrl}`,
    request: {
      method: normalizeMethod(entry.method),
      url: {
        raw: entry.url,
        protocol: parsedUrl?.protocol.replace(':', '') ?? 'https',
        host,
        port,
        path: pathSegs,
        query: querySegs.length ? querySegs : undefined,
      },
      header: headers,
      body,
    },
  };
}

const BROWSER_HEADERS = new Set([
  'accept', 'accept-encoding', 'accept-language', 'cache-control', 'connection', 'content-length', 'dnt', 'host',
  'origin', 'pragma', 'priority', 'referer', 'te', 'upgrade-insecure-requests', 'user-agent',
]);

/** Headers a browser adds by itself: not part of what an API call needs. Content-Type and anything custom stay. */
export function isBrowserHeader(name: string, value = ''): boolean {
  const n = name.toLowerCase();
  // An Accept that asks for something specific (a vendor media type, application/json) is part of the call
  if (n === 'accept') { const v = value.trim().toLowerCase(); return v === '' || v.startsWith('*/*') || v.startsWith('text/html'); }
  return n.startsWith('sec-') || n.startsWith(':') || BROWSER_HEADERS.has(n);
}

export function withoutBrowserHeaders(item: CollectionItem): CollectionItem {
  const req = item.request;
  if (!req?.header) return item;
  return { ...item, request: { ...req, header: req.header.filter(h => !isBrowserHeader(h.key, h.value)) } };
}
