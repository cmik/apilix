import { expect, it } from 'vitest';
import type { ApilixFlow } from '../types';
import { firstWords, outputDescriptions } from './flowDocs';

it('the beginning of a description, on one line and without its marks', () => {
  expect(firstWords('# Checkout\n\n---\nSigns in, then **orders** with [the API](https://a.test/x).\n\n- one\n- two')).toBe('Checkout Signs in, then orders with the API. one two');
  expect(firstWords('a'.repeat(300), 10)).toBe(`${'a'.repeat(10)}…`);
  expect(firstWords('snake_case stays, 3 * 4 too')).toBe('snake_case stays, 3 * 4 too');
  expect([firstWords(undefined), firstWords(5), firstWords('\n---\n')]).toEqual(['', '', '']);
  const from = Date.now();
  for (const c of ['[', '![', '](', '#', '`', '- ']) firstWords(c.repeat(50_000));
  expect(Date.now() - from).toBeLessThan(500);
});

it('the outputs are described by the first End block that does it', () => {
  const end = (id: string, values: unknown) => ({ id, type: 'end', x: 0, y: 0, data: { values } });
  const flow = { id: 'f', name: 'F', version: 1, edges: [], nodes: [end('a', [{ name: 'total' }, null]), end('b', [{ name: ' total ', description: 'Paid' }]), end('c', [{ name: 'total', description: 'Other' }]), end('d', 'x')] } as unknown as ApilixFlow;
  expect([...outputDescriptions(flow)]).toEqual([['total', 'Paid']]);
  expect(outputDescriptions(undefined).size).toBe(0);
});
