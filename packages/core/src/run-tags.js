'use strict';

// Request tags: labels stored on collection items (`item.apilix.tags`), on requests and on folders.
// A request carries its own tags plus those of every folder above it. A run can keep only the
// requests with at least one of some tags and drop those with any of other tags
// (`apilix run --tag smoke --exclude-tag slow`, and the Runner's tag filter).
// Pure functions, no Node API: the client shares them.

const MAX_TAG = 40;
const MAX_TAGS_PER_ITEM = 20;
const MAX_DEPTH = 64;
const TAG_RE = /^[a-z0-9][a-z0-9._:/-]*$/;

/** Canonical form of one tag (lower case, no leading '#'), or null when it is not a valid tag. */
function normalizeTag(raw) {
  if (typeof raw !== 'string') return null;
  const tag = raw.trim().replace(/^#/, '').toLowerCase();
  return tag.length > 0 && tag.length <= MAX_TAG && TAG_RE.test(tag) ? tag : null;
}

/** Valid, unique tags of a list (unknown input), capped. */
function sanitizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const value of raw) {
    const tag = normalizeTag(value);
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length >= MAX_TAGS_PER_ITEM) break;
  }
  return out;
}

/** The item's own tags (`item.apilix.tags`), sanitised. */
function readItemTags(item) {
  const ext = item && typeof item === 'object' ? item.apilix : null;
  return ext && typeof ext === 'object' ? sanitizeTags(ext.tags) : [];
}

/**
 * Call `visit(request, tags)` for every request of the tree, in tree order, with its effective tags
 * (its own and those of its folders, unique, outermost first).
 */
function walkRequestTags(items, visit, inherited = [], depth = 0) {
  if (!Array.isArray(items) || depth > MAX_DEPTH) return;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const own = readItemTags(item);
    const tags = own.length > 0 ? [...inherited, ...own.filter(t => !inherited.includes(t))] : inherited;
    if (Array.isArray(item.item)) walkRequestTags(item.item, visit, tags, depth + 1);
    else if (item.request) visit(item, tags);
  }
}

/**
 * Parse tag lists typed by a user (strings, comma-separated, or arrays of them).
 * @returns {{ include: string[], exclude: string[], invalid: string[] }}
 */
function parseTagFilter(include, exclude) {
  const invalid = [];
  const split = (input) => {
    const out = [];
    for (const chunk of [].concat(input ?? [])) {
      for (const part of String(chunk).split(',')) {
        if (!part.trim()) continue;
        const tag = normalizeTag(part);
        if (!tag) invalid.push(part.trim());
        else if (!out.includes(tag)) out.push(tag);
      }
    }
    return out;
  };
  return { include: split(include), exclude: split(exclude), invalid };
}

/** True when there is something to filter on. */
function hasTagFilter(filter) {
  return !!filter && ((filter.include?.length ?? 0) > 0 || (filter.exclude?.length ?? 0) > 0);
}

/** Whether a request with these effective tags is kept: any of `include` (when given), none of `exclude`. */
function matchesTagFilter(tags, filter) {
  if (!filter) return true;
  const include = filter.include || [];
  const exclude = filter.exclude || [];
  if (include.length > 0 && !include.some(t => tags.includes(t))) return false;
  return !exclude.some(t => tags.includes(t));
}

/** The requests of the tree kept by the filter, in tree order. */
function selectRequestsByTags(items, filter) {
  const out = [];
  walkRequestTags(items, (request, tags) => { if (matchesTagFilter(tags, filter)) out.push(request); });
  return out;
}

/** Effective tags of every request that has an id: Map(id -> tags). */
function requestTagsById(items) {
  const map = new Map();
  walkRequestTags(items, (request, tags) => { if (request.id) map.set(request.id, tags); });
  return map;
}

/** Every tag used in the tree with the number of requests carrying it (effective tags), sorted by tag. */
function listTags(items) {
  const counts = new Map();
  walkRequestTags(items, (_request, tags) => { for (const t of tags) counts.set(t, (counts.get(t) || 0) + 1); });
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([tag, count]) => ({ tag, count }));
}

module.exports = {
  MAX_TAG,
  MAX_TAGS_PER_ITEM,
  normalizeTag,
  sanitizeTags,
  readItemTags,
  walkRequestTags,
  parseTagFilter,
  hasTagFilter,
  matchesTagFilter,
  selectRequestsByTags,
  requestTagsById,
  listTags,
};
