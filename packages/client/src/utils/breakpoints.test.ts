// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import type { ApilixFlow } from '../types';
import { breakpointsOf, forgetBreakpoints, getBreakpoints, resetBreakpoints, setBreakpoint } from './breakpoints';
import { deleteWorkspace } from './storageDriver';

beforeEach(() => { localStorage.clear(); resetBreakpoints(); });
const node = (id: string, type: string, data: object = {}) => ({ id, type, x: 0, y: 0, data });
const flow = (id: string, nodes: object[]) => ({ id, name: id, version: 1, nodes, edges: [] }) as unknown as ApilixFlow;

it('breakpoints are kept on the device; a run gets those that are on, of the blocks that exist, in the flows it runs too', () => {
  const inner = flow('in', [node('s', 'start'), node('x', 'delay')]);
  const f = flow('f', [node('s', 'start'), node('a', 'delay'), node('b', 'delay'), node('i', 'flow', { flowId: 'in' })]);
  setBreakpoint('w', 'f', 'a', true);
  setBreakpoint('w', 'f', 'b', false);
  setBreakpoint('w', 'f', 'gone', true);
  setBreakpoint('w', 'in', 'x', true);
  setBreakpoint('w', 'other', 'x', true);
  resetBreakpoints(); // read again from the storage
  expect(getBreakpoints('w', 'f')).toEqual({ a: true, b: false, gone: true });
  expect(getBreakpoints('w', 'f')).toBe(getBreakpoints('w', 'f'));
  expect(breakpointsOf('w', f, [f, inner])).toEqual({ f: ['a'], in: ['x'] });
  expect(getBreakpoints('w2', 'f')).toEqual({});
  expect(getBreakpoints('w', 'constructor')).toEqual({});
});

it('they go away one by one, with their flow and with their workspace; odd storage is ignored', async () => {
  setBreakpoint('w', 'f', 'a', true);
  setBreakpoint('w', 'f', 'a', null);
  expect(localStorage.length).toBe(0);
  setBreakpoint('w', 'f', 'a', true);
  setBreakpoint('w', 'g', 'a', true);
  forgetBreakpoints('w', 'f');
  expect([getBreakpoints('w', 'f'), getBreakpoints('w', 'g')]).toEqual([{}, { a: true }]);
  await deleteWorkspace('w');
  expect(localStorage.length).toBe(0);
  for (const odd of ['nope', '[]', '{"f":[1],"g":{"a":"x"}}']) {
    localStorage.setItem('apilix_flow_breakpoints_w', odd);
    resetBreakpoints();
    expect([getBreakpoints('w', 'f'), getBreakpoints('w', 'g')]).toEqual([{}, {}]);
  }
});
