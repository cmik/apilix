import { describe, it, expect } from 'vitest';
import { mongoResultTable, MONGO_TABLE_MAX_ROWS, MONGO_TABLE_MAX_COLUMNS } from './mongoResultTable';

describe('mongoResultTable', () => {
  it('one row per document, columns in order of appearance', () => {
    const t = mongoResultTable(JSON.stringify([{ _id: 'a', name: 'Ada' }, { _id: 'b', age: 36, name: 'Bob' }]));
    expect(t?.columns).toEqual(['_id', 'name', 'age']);
    expect(t?.rowCount).toBe(2);
    expect(t?.rows[1]).toEqual({ _id: 'b', age: 36, name: 'Bob' });
    expect(t?.note).toBeUndefined();
  });

  it('a single document is one row', () => {
    const t = mongoResultTable('{"acknowledged":true,"insertedId":"x1"}');
    expect(t?.columns).toEqual(['acknowledged', 'insertedId']);
    expect(t?.rowCount).toBe(1);
  });

  it('elements that are not documents go to a "value" column', () => {
    const t = mongoResultTable('["a","b",3]');
    expect(t?.columns).toEqual(['value']);
    expect(t?.rows).toEqual([{ value: 'a' }, { value: 'b' }, { value: 3 }]);
  });

  it('scalars next to documents go to a column that cannot clash with a field named value', () => {
    const t = mongoResultTable('[1,{"value":2}]');
    expect(t?.columns).toEqual(['(value)', 'value']);
    expect(t?.rows).toEqual([{ '(value)': 1 }, { value: 2 }]);
  });

  it('nothing for an empty result, a scalar, null or a body that is not JSON', () => {
    expect(mongoResultTable('[]')).toBeNull();
    expect(mongoResultTable('42')).toBeNull();
    expect(mongoResultTable('null')).toBeNull();
    expect(mongoResultTable('')).toBeNull();
    expect(mongoResultTable(undefined)).toBeNull();
    expect(mongoResultTable('[{"a":1}]\n/* truncated: exceeded 10MB limit */')).toBeNull();
  });

  it('caps the rows and the columns and says so', () => {
    const many = Array.from({ length: MONGO_TABLE_MAX_ROWS + 5 }, (_, i) => ({ i }));
    const t1 = mongoResultTable(JSON.stringify(many));
    expect(t1?.rows).toHaveLength(MONGO_TABLE_MAX_ROWS);
    expect(t1?.rowCount).toBe(MONGO_TABLE_MAX_ROWS + 5);
    expect(t1?.note).toContain(`first ${MONGO_TABLE_MAX_ROWS} of ${MONGO_TABLE_MAX_ROWS + 5} documents`);

    const wide: Record<string, number> = {};
    for (let i = 0; i < MONGO_TABLE_MAX_COLUMNS + 3; i++) wide[`c${i}`] = i;
    const t2 = mongoResultTable(JSON.stringify([wide]));
    expect(t2?.columns).toHaveLength(MONGO_TABLE_MAX_COLUMNS);
    expect(t2?.note).toContain(`first ${MONGO_TABLE_MAX_COLUMNS} of ${MONGO_TABLE_MAX_COLUMNS + 3} columns`);
  });

  it('a __proto__ key is an ordinary column and changes nothing', () => {
    const t = mongoResultTable('[{"__proto__":{"polluted":1},"a":1}]');
    expect(t?.columns).toEqual(['__proto__', 'a']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
