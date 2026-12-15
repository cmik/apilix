import { describe, it, expect } from 'vitest';
import type { AppEnvironment } from '../types';
import { duplicateEnvironment, copyEnvironmentName } from './duplicateEnvironment';

const env = (_id: string, name: string, extra: Partial<AppEnvironment> = {}): AppEnvironment => ({ _id, name, values: [], ...extra });

describe('duplicateEnvironment', () => {
  const source = env('e1', 'Staging', {
    id: 'postman-id',
    values: [
      { key: 'host', value: 'https://s.example', enabled: true, type: 'default' },
      { key: 'token', value: 'abc', enabled: false, type: 'secret', secret: true },
    ],
  });

  it('copies every variable with its flags, under a new id and without the Postman id', () => {
    const copy = duplicateEnvironment([source], source, 'e2');
    expect(copy._id).toBe('e2');
    expect(copy.id).toBeUndefined();
    expect(copy.name).toBe('Staging (Copy)');
    expect(copy.values).toEqual(source.values);
  });

  it('shares nothing with the source', () => {
    const copy = duplicateEnvironment([source], source, 'e2');
    copy.values[0].value = 'changed';
    expect(source.values[0].value).toBe('https://s.example');
    expect(copy.values).not.toBe(source.values);
  });

  it('picks a free name: (Copy), (Copy 2), (Copy 3), ignoring case', () => {
    expect(copyEnvironmentName([env('1', 'A')], 'A')).toBe('A (Copy)');
    expect(copyEnvironmentName([env('1', 'A'), env('2', 'a (copy)')], 'A')).toBe('A (Copy 2)');
    expect(copyEnvironmentName([env('1', 'A'), env('2', 'A (Copy)'), env('3', 'A (Copy 2)')], 'A')).toBe('A (Copy 3)');
    expect(copyEnvironmentName([env('1', 'A (Copy)')], 'A (Copy)')).toBe('A (Copy) (Copy)');
    expect(copyEnvironmentName([env('1', 'Prod '), env('2', 'Prod (Copy)')], 'Prod ')).toBe('Prod (Copy 2)');
  });
});
