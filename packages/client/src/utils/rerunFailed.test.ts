import { describe, it, expect } from 'vitest';
import { planRerun, rerunUnavailableReason, describeRerun } from './rerunFailed';
import type { CollectionItem, RunnerIteration, RunnerIterationResult } from '../types';

const req = (id: string, name: string, url = `http://x/${name}`): CollectionItem =>
  ({ id, name, request: { method: 'GET', url } } as unknown as CollectionItem);

const res = (name: string, requestId: string | undefined, passed: boolean, url = `http://x/${name}`) =>
  ({ name, method: 'GET', url, requestId, status: 200, testResults: [{ name: 't', passed }] }) as unknown as RunnerIterationResult;

const items: CollectionItem[] = [
  req('a', 'A'),
  { id: 'f', name: 'Folder', item: [req('b', 'B'), req('c', 'C')] } as unknown as CollectionItem,
];

describe('planRerun', () => {
  it('keeps only the failed (iteration, request) pairs, with their data rows and numbers', () => {
    const iterations: RunnerIteration[] = [
      { iteration: 1, dataRow: { n: '1' }, results: [res('A', 'a', true), res('B', 'b', false)] },
      { iteration: 2, dataRow: { n: '2' }, results: [res('A', 'a', true), res('B', 'b', true)] },
      { iteration: 3, dataRow: { n: '3' }, results: [res('C', 'c', false)] },
    ];
    const plan = planRerun(iterations, items, ['a', 'b', 'c']);
    expect(plan.only).toEqual([{ iteration: 1, requestId: 'b' }, { iteration: 3, requestId: 'c' }]);
    expect(plan.dataRows).toEqual([{ n: '1' }, { n: '3' }]);
    expect(plan.iterationNumbers).toEqual([1, 3]);
    expect(plan.requestIds).toEqual(['b', 'c']);
    expect(plan.legacy).toBe(false);
  });

  it('follows the given order, then appends other failed requests', () => {
    const iterations: RunnerIteration[] = [
      { iteration: 1, dataRow: {}, results: [res('B', 'b', false), res('C', 'c', false)] },
    ];
    expect(planRerun(iterations, items, ['c']).requestIds).toEqual(['c', 'b']);
  });

  it('reports failed requests that no longer exist in the collection', () => {
    const iterations: RunnerIteration[] = [
      { iteration: 1, dataRow: {}, results: [res('Gone', 'zzz', false), res('A', 'a', false)] },
    ];
    const plan = planRerun(iterations, items);
    expect(plan.only).toEqual([{ iteration: 1, requestId: 'a' }]);
    expect(plan.unmapped).toEqual([{ iteration: 1, name: 'Gone' }]);
  });

  it('matches a run without request ids by name, method and URL, and flags it', () => {
    const iterations: RunnerIteration[] = [
      { iteration: 1, dataRow: {}, results: [res('B', undefined, false)] },
    ];
    const plan = planRerun(iterations, items);
    expect(plan.only).toEqual([{ iteration: 1, requestId: 'b' }]);
    expect(plan.legacy).toBe(true);
    expect(describeRerun(plan)).toMatch(/may be inexact/);
  });

  it('counts an error as a failure', () => {
    const iterations: RunnerIteration[] = [
      { iteration: 1, dataRow: {}, results: [{ ...res('A', 'a', true), error: 'ECONNREFUSED' }] },
    ];
    expect(planRerun(iterations, items).only).toHaveLength(1);
  });
});

describe('rerunUnavailableReason / describeRerun', () => {
  const empty = { only: [], dataRows: [], iterationNumbers: [], requestIds: [], unmapped: [], legacy: false };

  it('explains why nothing can be run', () => {
    expect(rerunUnavailableReason(empty, 0)).toMatch(/No failed request/);
    expect(rerunUnavailableReason(empty, 2)).toMatch(/no longer exist/);
  });

  it('is available when there is something to run', () => {
    const plan = { ...empty, only: [{ iteration: 1, requestId: 'a' }] };
    expect(rerunUnavailableReason(plan, 1)).toBeNull();
    expect(describeRerun(plan)).toBe('Run again 1 failed request');
  });
});
