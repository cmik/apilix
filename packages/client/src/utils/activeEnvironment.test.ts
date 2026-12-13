import { describe, it, expect } from 'vitest';
import type { AppEnvironment } from '../types';
import { environmentName } from './activeEnvironment';

const envs: AppEnvironment[] = [
  { _id: 'env-1', name: 'staging', values: [] },
  { _id: 'env-2', name: 'prod', values: [], id: 'postman-uid' },
];

describe('environmentName', () => {
  it('finds the environment by its _id', () => {
    expect(environmentName(envs, 'env-1')).toBe('staging');
    expect(environmentName(envs, 'env-2')).toBe('prod');
  });
  it('does not look at the Postman `id`, and gives nothing for no or an unknown id', () => {
    expect(environmentName(envs, 'postman-uid')).toBeUndefined();
    expect(environmentName(envs, null)).toBeUndefined();
    expect(environmentName(envs, undefined)).toBeUndefined();
    expect(environmentName(envs, 'nope')).toBeUndefined();
  });
});
