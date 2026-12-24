import { describe, expect, it } from 'vitest';
import { scriptSecretKeys } from './scriptSecrets';

const env = { _id: 'e', name: 'e', values: [
  { key: 'token', value: 'abc', enabled: true, secret: true },
  { key: 'url', value: 'x', enabled: true },
  { key: 'off', value: 'y', enabled: false, secret: true },
] };
const meta = { apiKey: { secret: true }, plain: {} };

describe('scriptSecretKeys', () => {
  it('hides the secret variables by default', () => {
    expect(scriptSecretKeys({ settings: {}, globalVariableMeta: meta }, 'c1', env)).toEqual(['token', 'apiKey']);
  });

  it('hides nothing for an allowed collection', () => {
    expect(scriptSecretKeys({ settings: { scriptSecretsAllowed: ['c1'] }, globalVariableMeta: meta }, 'c1', env)).toEqual([]);
    expect(scriptSecretKeys({ settings: { scriptSecretsAllowed: ['c1'] } }, 'c2', env)).toEqual(['token']);
  });

  it('lets the global switch win', () => {
    expect(scriptSecretKeys({ settings: { protectScriptSecrets: false }, globalVariableMeta: meta }, 'c1', env)).toEqual([]);
  });
});
