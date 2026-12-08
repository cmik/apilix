import { describe, it, expect } from 'vitest';
import { redactDoc, restoreSecrets, secretValuesOf, sensitiveChanges, deletions, PLACEHOLDER } from './mcpBridge';
import type { WorkspaceData } from '../types';

/** The app identifies an environment by `_id`. `id` comes from Postman files: it can be missing or repeated. */
const env = (_id: string, secret: string, id?: string) => ({ _id, ...(id ? { id } : {}), name: _id, values: [{ key: 'token', value: secret, enabled: true, secret: true }] });
const doc = (...environments: unknown[]) => ({ collections: [], environments, collectionVariables: {}, globalVariables: {} }) as unknown as WorkspaceData;

describe.each([['without id', undefined], ['sharing an id', 'imported-twice']])('environments %s', (_label, id) => {
  const current = doc(env('dev', 'secret-of-dev', id), env('prod', 'secret-of-prod', id));

  it('each keeps its own secret when a change comes back', () => {
    const back = restoreSecrets(redactDoc(current), current);
    expect(back.environments.map((e) => e.values[0].value)).toEqual(['secret-of-dev', 'secret-of-prod']);
  });

  it('are told apart for runs, approvals and deletions', () => {
    expect(secretValuesOf(current).environments).toEqual({ dev: { token: 'secret-of-dev' }, prod: { token: 'secret-of-prod' } });
    const redacted = redactDoc(current);
    expect(redacted.environments[1].values[0].value).toBe(PLACEHOLDER);
    expect(sensitiveChanges(redacted, redacted)).toEqual([]);
    expect(deletions(redacted, doc(redacted.environments[0]))).toEqual(['Environment "prod"']);
  });
});
