import { describe, it, expect } from 'vitest';
import { cycleTagInFilter, requestIdsMatching, itemTags, withItemTags, setItemTagsInTree, collectionTags, tagsByRequestId, requestIdsWithTag, inheritedTags } from './itemTags';
import type { CollectionItem } from '../types';

const req = (id: string, tags?: string[]): CollectionItem =>
  ({ id, name: id, request: { method: 'GET', url: { raw: `http://x/${id}` } }, ...(tags ? { apilix: { tags } } : {}) }) as CollectionItem;
const tree: CollectionItem[] = [
  req('a', ['smoke']),
  { id: 'f', name: 'F', apilix: { tags: ['orders'] }, item: [req('b', ['Smoke', 'slow']), { id: 'g', name: 'G', item: [req('c')] }] },
];

describe('itemTags', () => {
  it('reads and replaces the tags of an item, keeping other extension fields', () => {
    expect(itemTags(tree[1].item![0])).toEqual(['smoke', 'slow']);
    expect(itemTags(null)).toEqual([]);
    const withOther = { ...req('x'), apilix: { tags: ['a'], other: 1 } } as unknown as CollectionItem;
    expect(withItemTags(withOther, ['B', 'b', 'bad tag']).apilix).toEqual({ other: 1, tags: ['b'] });
    expect(withItemTags(withOther, []).apilix).toEqual({ other: 1 });
    expect('apilix' in withItemTags(req('y', ['a']), [])).toBe(false);
  });

  it('sets tags on a folder or a request in the tree, and keeps the same tree for an unknown id', () => {
    const next = setItemTagsInTree(tree, 'g', ['deep']);
    expect(next).not.toBe(tree);
    expect(next[0]).toBe(tree[0]);
    expect(itemTags(next[1].item![1])).toEqual(['deep']);
    expect(setItemTagsInTree(tree, 'nope', ['x'])).toBe(tree);
  });

  it('lists tags with folder inheritance, and selects by tag in tree order', () => {
    expect(collectionTags(tree)).toEqual([{ tag: 'orders', count: 2 }, { tag: 'slow', count: 1 }, { tag: 'smoke', count: 2 }]);
    expect(tagsByRequestId(tree).get('c')).toEqual(['orders']);
    expect(requestIdsWithTag(tree, 'smoke')).toEqual(['a', 'b']);
    expect(requestIdsWithTag(tree, 'orders')).toEqual(['b', 'c']);
  });

  it('gives the tags inherited from the folders above an item', () => {
    expect(inheritedTags(tree, 'c')).toEqual(['orders']);
    expect(inheritedTags(tree, 'f')).toEqual([]);
    expect(inheritedTags(tree, 'a')).toEqual([]);
    expect(inheritedTags(tree, 'nope')).toEqual([]);
  });

  it('cycles a tag through included, excluded and cleared, and selects with the filter', () => {
    let f = { include: [] as string[], exclude: [] as string[] };
    f = cycleTagInFilter(f, 'smoke');
    expect(f).toEqual({ include: ['smoke'], exclude: [] });
    f = cycleTagInFilter(f, 'slow');
    f = cycleTagInFilter(f, 'smoke');
    expect(f).toEqual({ include: ['slow'], exclude: ['smoke'] });
    f = cycleTagInFilter(f, 'smoke');
    expect(f).toEqual({ include: ['slow'], exclude: [] });
    expect(requestIdsMatching(tree, { include: ['smoke'], exclude: ['slow'] })).toEqual(['a']);
    expect(requestIdsMatching(tree, { include: [], exclude: ['orders'] })).toEqual(['a']);
  });
});
