import { describe, it, expect } from 'vitest';
import { allDescendants, countDescendants, directChildren, inRunOrder } from './childRequests';
import type { ChildRequestLog } from '../api';

const child = (name: string, extra: Partial<ChildRequestLog['result']> = {}): ChildRequestLog => ({
  name, method: 'GET', result: { status: 200, statusText: 'OK', responseTime: 1, headers: {}, body: '', size: 0, ...extra } as ChildRequestLog['result'],
});

describe('child requests of a result', () => {
  const leaf = child('leaf');
  const mid = child('mid', { testChildRequests: [leaf] });
  const pre = child('pre');
  const top = child('top', { preChildRequests: [pre], testChildRequests: [mid] });
  const result = { preChildRequests: [child('p0')], testChildRequests: [top] };

  it('lists the direct children, pre-request first', () => {
    expect(directChildren(result).map(n => `${n.tag}:${n.child.name}`)).toEqual(['pre:p0', 'test:top']);
    expect(directChildren(undefined)).toEqual([]);
  });

  it('counts and lists every descendant, parents before their own children', () => {
    expect(allDescendants(result).map(c => c.name)).toEqual(['p0', 'top', 'pre', 'mid', 'leaf']);
    expect(countDescendants(result)).toBe(5);
    expect(countDescendants({})).toBe(0);
  });

  it('gives the order the requests ran in around the request itself', () => {
    const order = inRunOrder(result);
    expect(order.before.map(c => c.name)).toEqual(['p0']);
    expect(order.after.map(c => c.name)).toEqual(['pre', 'top', 'mid', 'leaf']);
  });

  it('follows a request that launches itself, to any depth', () => {
    let node: ChildRequestLog = child('Loop');
    for (let i = 0; i < 10; i++) node = child('Loop', { testChildRequests: [node] });
    expect(countDescendants({ testChildRequests: [node] })).toBe(11);
  });

  it('does not recurse forever on a result that contains itself', () => {
    const loop = child('x');
    (loop.result as { testChildRequests?: ChildRequestLog[] }).testChildRequests = [loop];
    expect(countDescendants({ testChildRequests: [loop] })).toBeGreaterThan(0);
    expect(countDescendants({ testChildRequests: [loop] })).toBeLessThan(500);
  });
});
