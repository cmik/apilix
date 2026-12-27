import { expect, it } from 'vitest';
import { rebaseEdit } from './editRebase';

it('keeps the edited fields and takes the new value of the others', () => {
  const before = { url: 'a', test: 'old()', headers: [{ key: 'x' }], timeout: undefined as number | undefined };
  const after = { url: 'b', test: '', headers: [{ key: 'y' }], timeout: 5 };
  expect(rebaseEdit({ ...before, url: 'mine' }, before, after)).toEqual({ url: 'mine', test: '', headers: [{ key: 'y' }], timeout: 5 });
  expect(rebaseEdit({ ...before, headers: [{ key: 'z' }] }, before, after).headers).toEqual([{ key: 'z' }]);
});
