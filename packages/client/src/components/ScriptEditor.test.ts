// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { getContext } from './ScriptEditor';

const dbs = [
  { id: 'pg1', name: 'Main Postgres', type: 'postgres' },
  { id: 'my1', name: 'Reports MySQL', type: 'mysql' },
  { id: 'mg1', name: 'Mongo Prod', type: 'mongodb' },
  { id: 'rd1', name: 'Cache', type: 'redis' },
  { id: 'dy1', name: 'Dynamo', type: 'dynamodb' },
];
const labels = (text: string) => getContext(text, [], [], dbs)?.completions.map(c => c.label) ?? [];

describe('apx.db autocomplete', () => {
  it('offers db at the root of apx and pm', () => {
    expect(labels('apx.')).toContain('db');
    expect(labels('pm.')).toContain('db');
    expect(labels('apx.d')).toContain('db');
  });

  it('offers query and mongoQuery after apx.db.', () => {
    expect(labels('apx.db.')).toEqual([
      'query(connectionId, sql, params?)',
      'mongoQuery(connectionId, operation, document, options?)',
    ]);
    expect(getContext('apx.db.mon', [], [], dbs)?.prefix).toBe('mon');
  });

  it('suggests only the SQL-type connections inside query(\'', () => {
    expect(labels("const r = await apx.db.query('")).toEqual(['pg1 (Main Postgres)', 'my1 (Reports MySQL)']);
    expect(labels('await apx.db.query("p')).toEqual(['pg1 (Main Postgres)']);
  });

  it('works under pm. and with a template literal, and not for Redis or DynamoDB', () => {
    expect(labels('pm.db.query(\'')).toEqual(['pg1 (Main Postgres)', 'my1 (Reports MySQL)']);
    expect(labels('await apx.db.query(`')).toEqual(['pg1 (Main Postgres)', 'my1 (Reports MySQL)']);
    expect(labels("apx.db.query('rd")).toEqual([]);
  });

  it('suggests only the MongoDB connections inside mongoQuery(\'', () => {
    expect(labels("apx.db.mongoQuery('")).toEqual(['mg1 (Mongo Prod)']);
    const ctx = getContext("apx.db.mongoQuery('mg", [], [], dbs);
    expect(ctx?.prefix).toBe('mg');
    expect(ctx?.completions[0].insert).toBe('mg1');
  });

  it('suggests the Mongo operations for the second argument', () => {
    const ops = labels("apx.db.mongoQuery('mg1', '");
    expect(ops).toEqual(expect.arrayContaining(['find', 'findOne', 'aggregate', 'insertOne', 'updateMany', 'deleteMany']));
    expect(getContext("apx.db.mongoQuery('mg1', 'fi", [], [], dbs)?.prefix).toBe('fi');
  });

  it('suggests the operations when the connection is held in a variable', () => {
    expect(labels("apx.db.mongoQuery(connId, '")).toContain('findOne');
    expect(labels("apx.db.mongoQuery(`mg1`, `")).toContain('aggregate');
  });

  it('offers nothing for an unknown connection prefix', () => {
    expect(getContext("apx.db.query('zzz", [], [], dbs)).toBeNull();
  });
});
