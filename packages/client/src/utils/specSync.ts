import type { AppCollection, CollectionItem } from '../types';
import { applyOpenApiHostReplacements, assignFreshIds, filterOpenApiItemsByRequestIds, parseOpenApiSpecWithPreview } from './openApiUtils';
import type { SpecSource } from './specMemory';
import { addedOperations, diffSpecTexts } from './specChanges';

export interface NewOperation {
  /** The importer's id for the operation: `oa:METHOD:/path`. */
  id: string;
  method: string;
  path: string;
  name: string;
  tag?: string;
}

/**
 * Operations the newer specification adds to the one the collection was built from, that the collection has no
 * request for yet. Operations the user left out of the import dialog are not new: they were in the first version.
 */
export function newOperations(baseText: string, newerText: string, collection: AppCollection): NewOperation[] {
  const diff = diffSpecTexts(baseText, newerText);
  const wanted = addedOperations(diff, newerText, collection).filter(o => !o.covered);
  if (wanted.length === 0) return [];
  const previews = new Map(parseOpenApiSpecWithPreview(newerText).requestPreviews.map(p => [p.id, p]));
  const out: NewOperation[] = [];
  for (const o of wanted) {
    const id = `oa:${o.method.toUpperCase()}:${o.path}`;
    const p = previews.get(id);
    if (p) out.push({ id, method: p.method, path: p.path, name: p.name, tag: p.tag });
  }
  return out;
}

/**
 * The collection with the requests for `ids` (operation ids from `newOperations`) built from the newer
 * specification, the way the import builds them (same host rewrites). A request goes into the folder that
 * already carries its tag's name, else at the root. Nothing existing is touched.
 */
export function withNewOperations(
  collection: AppCollection,
  newerText: string,
  ids: string[],
  source: Pick<SpecSource, 'hostReplacements'> | undefined,
): { collection: AppCollection; added: number; literalAddress: number } {
  if (ids.length === 0) return { collection, added: 0, literalAddress: 0 };
  const parsed = parseOpenApiSpecWithPreview(newerText);
  let fresh: CollectionItem[] = assignFreshIds(filterOpenApiItemsByRequestIds(parsed.items, ids));
  const rules = source?.hostReplacements ?? [];
  if (rules.length) fresh = applyOpenApiHostReplacements(fresh, rules);
  // The newer version may serve from another host or path than the first one, so no rewrite matched: when the import
  // used a single rewrite, its target is the variable every request of the collection uses, so use it here too.
  if (rules.length === 1) fresh = mapUrls(fresh, raw => (ORIGIN.test(raw) ? raw.replace(ORIGIN, rules[0].to) : raw));
  let literalAddress = 0;
  mapUrls(fresh, raw => { if (ORIGIN.test(raw)) literalAddress++; return raw; });

  const count = (nodes: CollectionItem[]): number => nodes.reduce((n, i) => n + (i.item ? count(i.item) : 1), 0);
  const added = count(fresh);
  let items = collection.item;
  for (const node of fresh) {
    const target = node.item ? findFolder(items, node.name) : undefined;
    if (node.item && target) items = appendInFolder(items, target, node.item);
    else items = [...items, node];
  }
  return { collection: { ...collection, item: items }, added, literalAddress };
}

const ORIGIN = /^https?:\/\/[^/?#]+/i;

/** Applies `fn` to the raw address of every request (the tree is copied, not changed). */
function mapUrls(nodes: CollectionItem[], fn: (raw: string) => string): CollectionItem[] {
  return nodes.map(n => {
    if (n.item) return { ...n, item: mapUrls(n.item, fn) };
    const url = n.request?.url;
    if (!n.request || url === undefined) return n;
    if (typeof url === 'string') return { ...n, request: { ...n.request, url: fn(url) } };
    return { ...n, request: { ...n.request, url: { ...url, raw: fn(url.raw) } } };
  });
}

/** The first folder called `name`, at any depth (the user may have moved the tag folder). */
function findFolder(nodes: CollectionItem[], name: string): CollectionItem | undefined {
  for (const n of nodes) {
    if (!n.item) continue;
    if (n.name === name) return n;
    const inner = findFolder(n.item, name);
    if (inner) return inner;
  }
  return undefined;
}

function appendInFolder(nodes: CollectionItem[], folder: CollectionItem, extra: CollectionItem[]): CollectionItem[] {
  return nodes.map(n => {
    if (n === folder) return { ...n, item: [...(n.item ?? []), ...extra] };
    return n.item ? { ...n, item: appendInFolder(n.item, folder, extra) } : n;
  });
}
