import { describe, expect, it } from 'vitest';
import type { AppCollection, CollectionItem, WorkspaceData } from '../../types';
import { mergeWorkspaces } from './workspaceMerge';

/** Random edits on both sides of a sync, from a fixed seed: whatever people do, nothing may vanish or double. */
function random(seed: number) {
  let s = seed;
  return (n: number) => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; };
}

const request = (id: string): CollectionItem => ({ id, name: id, request: { method: 'GET', url: { raw: `https://a.test/${id}` } } });
const start = (): WorkspaceData => ({
  collections: ['c1', 'c2'].map((c) => ({
    _id: c, info: { name: c, schema: '' },
    item: [request(`${c}a`), { id: `${c}f`, name: 'F', item: [request(`${c}b`), request(`${c}c`), { id: `${c}g`, name: 'G', item: [request(`${c}d`)] }] }, request(`${c}e`)],
  })),
  environments: [], activeEnvironmentId: null, collectionVariables: {}, globalVariables: {}, cookieJar: {}, mockCollections: [], mockRoutes: [], mockPort: 3002,
});

type Spot = { list: CollectionItem[]; index: number; item: CollectionItem };
const spots = (ws: WorkspaceData): Spot[] => {
  const out: Spot[] = [];
  const walk = (list: CollectionItem[]) => list.forEach((item, index) => { out.push({ list, index, item }); if (item.item) walk(item.item); });
  ws.collections.forEach((c: AppCollection) => walk(c.item));
  return out;
};
const lists = (ws: WorkspaceData) => [...ws.collections.map((c) => c.item), ...spots(ws).flatMap((s) => (s.item.item ? [s.item.item] : []))];
const holds = (item: CollectionItem, list: CollectionItem[]): boolean => item.item === list || !!item.item?.some((i) => holds(i, list));

/** Returns the ids it edited. */
function change(ws: WorkspaceData, who: string, pick: (n: number) => number, times: number, deletes: boolean): Set<string> {
  const edited = new Set<string>();
  for (let k = 0; k < times; k++) {
    const all = spots(ws);
    if (!all.length) break;
    const spot = all[pick(all.length)];
    const action = pick(deletes ? 5 : 4);
    if (action === 0 && spot.item.request) { spot.item.request.method = who; edited.add(spot.item.id!); }
    else if (action === 1) {
      const into = lists(ws)[pick(lists(ws).length)];
      if (holds(spot.item, into)) continue;
      spot.list.splice(spot.index, 1);
      into.splice(pick(into.length + 1), 0, spot.item);
    } else if (action === 2) { const into = lists(ws)[pick(lists(ws).length)]; into.splice(pick(into.length + 1), 0, request(`${who}${k}`)); }
    else if (action === 3) spot.list.splice(pick(spot.list.length), 0, ...spot.list.splice(spot.index, 1));
    else if (action === 4) spot.list.splice(spot.index, 1);
  }
  return edited;
}

const ids = (ws: WorkspaceData) => spots(ws).map((s) => s.item.id!);

describe('merging random changes', () => {
  it('a side that changed nothing never matters', () => {
    for (let seed = 1; seed <= 1500; seed++) {
      const pick = random(seed); const changed = start();
      change(changed, 'X', pick, 1 + pick(6), true);
      expect(mergeWorkspaces(start(), changed, start()).merged.collections, `seed ${seed}`).toEqual(changed.collections);
      const back = mergeWorkspaces(start(), start(), changed);
      expect(back.conflicts, `seed ${seed}`).toEqual([]);
      expect(back.merged.collections, `seed ${seed}`).toEqual(changed.collections);
    }
  });

  it('keeps every request of both sides once, with its edits', () => {
    for (let seed = 1; seed <= 3000; seed++) {
      const pick = random(seed); const [l, r] = [start(), start()]; const deletes = seed % 2 === 0;
      const le = change(l, 'L', pick, 1 + pick(5), deletes); const re = change(r, 'R', pick, 1 + pick(5), deletes);
      const { merged, conflicts } = mergeWorkspaces(start(), l, r);
      const got = ids(merged); const [li, ri, bi] = [ids(l), ids(r), ids(start())];
      for (const id of li) if (ri.includes(id) || !bi.includes(id)) expect(got, `seed ${seed}: ${id} lost`).toContain(id);
      for (const id of ri) if (!bi.includes(id)) expect(got, `seed ${seed}: ${id} lost`).toContain(id);
      expect(new Set(got).size, `seed ${seed}: ${got}`).toBe(got.length);
      for (const { item } of spots(merged)) {
        const [byL, byR] = [le.has(item.id!) && li.includes(item.id!), re.has(item.id!) && ri.includes(item.id!)]; // not edited, then deleted
        if (byL || byR) expect(item.request!.method, `seed ${seed}: ${item.id}`).toBe(byL ? 'L' : 'R');
        if (byL && byR) expect(conflicts.some((c) => c.id.startsWith(`${item.id}#`)), `seed ${seed}: ${item.id}`).toBe(true);
      }
    }
  });
});
