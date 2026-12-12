import { sanitizeTags, normalizeTag, readItemTags, listTags, requestTagsById, selectRequestsByTags, MAX_TAG, MAX_TAGS_PER_ITEM } from '@apilix/core/run-tags';
import type { CollectionItem } from '../types';

export { normalizeTag, MAX_TAG, MAX_TAGS_PER_ITEM };

/** Own tags of an item (request or folder), sanitised. */
export function itemTags(item: CollectionItem | null | undefined): string[] {
  return item ? (readItemTags(item) as string[]) : [];
}

/** The item with its tags replaced; the `apilix` key is dropped when nothing is left in it. */
export function withItemTags(item: CollectionItem, tags: string[]): CollectionItem {
  const clean = sanitizeTags(tags) as string[];
  const { tags: _old, ...rest } = item.apilix ?? {};
  const apilix = clean.length > 0 ? { ...rest, tags: clean } : rest;
  const { apilix: _ext, ...withoutExt } = item;
  return Object.keys(apilix).length > 0 ? { ...withoutExt, apilix } : withoutExt;
}

/** The tree with the tags of the item `id` replaced (request or folder). Same tree when the id is not found. */
export function setItemTagsInTree(items: CollectionItem[], id: string, tags: string[]): CollectionItem[] {
  let changed = false;
  const walk = (nodes: CollectionItem[]): CollectionItem[] => nodes.map(node => {
    if (node.id === id) { changed = true; return withItemTags(node, tags); }
    if (node.item) {
      const next = walk(node.item);
      return next === node.item ? node : { ...node, item: next };
    }
    return node;
  });
  const out = walk(items);
  return changed ? out : items;
}

/** Every tag of the tree with the number of requests carrying it (folder tags included), sorted. */
export function collectionTags(items: CollectionItem[]): Array<{ tag: string; count: number }> {
  return listTags(items) as Array<{ tag: string; count: number }>;
}

/** Effective tags (own + folders) of every request with an id. */
export function tagsByRequestId(items: CollectionItem[]): Map<string, string[]> {
  return requestTagsById(items) as Map<string, string[]>;
}

/** Tags to keep (any of `include`, when given) and to drop (any of `exclude`). */
export interface TagFilter {
  include: string[];
  exclude: string[];
}

export const NO_TAG_FILTER: TagFilter = { include: [], exclude: [] };

export function hasTagFilter(filter: TagFilter): boolean {
  return filter.include.length > 0 || filter.exclude.length > 0;
}

/** Next state of a tag in the filter: not used -> included -> excluded -> not used. */
export function cycleTagInFilter(filter: TagFilter, tag: string): TagFilter {
  if (filter.include.includes(tag)) return { include: filter.include.filter(t => t !== tag), exclude: [...filter.exclude, tag] };
  if (filter.exclude.includes(tag)) return { include: filter.include, exclude: filter.exclude.filter(t => t !== tag) };
  return { include: [...filter.include, tag], exclude: filter.exclude };
}

/** Ids of the requests kept by the filter (folder tags included), in tree order. */
export function requestIdsMatching(items: CollectionItem[], filter: TagFilter): string[] {
  return (selectRequestsByTags(items, filter) as CollectionItem[])
    .map(r => r.id)
    .filter((id): id is string => !!id);
}

/** Ids of the requests carrying the tag (folder tags included), in tree order. */
export function requestIdsWithTag(items: CollectionItem[], tag: string): string[] {
  return (selectRequestsByTags(items, { include: [tag], exclude: [] }) as CollectionItem[])
    .map(r => r.id)
    .filter((id): id is string => !!id);
}

/** Tags the item `id` gets from the folders above it (not its own), outermost first. */
export function inheritedTags(items: CollectionItem[], id: string): string[] {
  const find = (nodes: CollectionItem[], acc: string[]): string[] | null => {
    for (const node of nodes) {
      if (node.id === id) return acc;
      if (node.item) {
        const own = itemTags(node);
        const found = find(node.item, [...acc, ...own.filter(t => !acc.includes(t))]);
        if (found) return found;
      }
    }
    return null;
  };
  return find(items, []) ?? [];
}
