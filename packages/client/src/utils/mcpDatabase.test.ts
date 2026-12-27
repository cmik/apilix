import { describe, it, expect } from 'vitest';
import { connectionFingerprint, describeConnection, databaseVariables } from './mcpDatabase';
import type { DatabaseConnection } from '../types';

const conn = (extra: Record<string, unknown> = {}) => ({ _id: 'd1', name: 'Main', type: 'postgres', host: 'db.test', port: 5432, database: 'app', username: 'ro', password: '{{pw}}', ...extra }) as unknown as DatabaseConnection;

describe('agent database queries', () => {
  it('a connection that points elsewhere or logs in differently is not the one that was approved', () => {
    const base = connectionFingerprint(conn(), {});
    expect(connectionFingerprint(conn(), {})).toBe(base);
    for (const change of [{ host: 'other.test' }, { database: 'x' }, { username: 'admin' }, { password: '{{other}}' }, { port: 1 }, { sslRejectUnauthorized: false }, { sslCAPath: '/x.pem' }, { allowPublicKeyRetrieval: true }]) expect(connectionFingerprint(conn(change), {})).not.toBe(base);
    expect(connectionFingerprint(conn({ name: 'Renamed' }), {})).toBe(base);
    // a variable with another value is another server
    const templated = conn({ host: '{{db_host}}' });
    expect(connectionFingerprint(templated, { db_host: 'staging.test' })).not.toBe(connectionFingerprint(templated, { db_host: 'prod.test' }));
    expect(describeConnection(templated, { db_host: 'prod.test' })).toContain('prod.test');
  });

  it('describes where it points and never shows a password', () => {
    const line = describeConnection(conn({ password: 'literalPassword' }), {});
    expect(line).toBe('"Main" (postgres) db.test:5432/app as ro');
    expect(line).not.toContain('literalPassword');
    expect(describeConnection(conn({ type: 'sqlite', filePath: '/data/a.db', host: undefined }), {})).toContain('/data/a.db');
  });

  it('variables: the active environment wins over globals, disabled rows are left out', () => {
    const vars = databaseVariables({
      globalVariables: { a: 'g', b: 'g' },
      activeEnvironmentId: 'e1',
      environments: [{ _id: 'e1', name: 'E', values: [{ key: 'b', value: 'env', enabled: true }, { key: 'c', value: 'off', enabled: false }] }],
    } as never);
    expect(vars).toEqual({ a: 'g', b: 'env' });
  });
});
