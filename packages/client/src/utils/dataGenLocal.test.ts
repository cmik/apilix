import { describe, it, expect } from 'vitest';
import { parse as parseCsv } from 'csv-parse/sync';
import type { CollectionItem } from '../types';
import {
  buildCsv, escapeCsvValue, fieldMutations, generateLocalRows, inferFieldsFromItems, inferFieldType, validValue, MAX_ROWS,
  DATA_GEN_CATEGORIES, type DataGenCategory, type DataGenField,
} from './dataGenLocal';

const ALL: DataGenCategory[] = DATA_GEN_CATEGORIES.map(c => c.key);
const fields: DataGenField[] = [
  { name: 'email', type: 'email', required: true },
  { name: 'age', type: 'integer', min: 0, max: 120 },
  { name: 'nickname', type: 'string', maxLength: 20, required: false },
];

// The scope rule of the feature, written independently of the production code: nothing destructive, nothing that
// runs a command, waits, reads a file or calls another host.
const OUT_OF_SCOPE = [
  /\b(?:drop|truncate|alter)\s+(?:table|database|schema|user)\b/i, /\bdelete\s+from\b/i, /\binsert\s+into\b/i, /\bunion\s+select\b/i,
  /\b(?:sleep|benchmark|xp_cmdshell|load_file)\s*\(/i, /\bwaitfor\s+delay\b/i, /\$\(|`/, /(?:^|[;&|\s])(?:rm|curl|wget|nc|bash|sh)\s+-?\w/i,
  /\/etc\/passwd/i, /\b(?:ldap|gopher|ftp|file|jndi):/i, /https?:\/\/(?!example\.com|localhost)/i,
];

describe('generateLocalRows', () => {
  it('is deterministic and never returns more than 200 rows', () => {
    const a = generateLocalRows(fields, ALL, 100000);
    const b = generateLocalRows(fields, ALL, 100000);
    expect(a).toEqual(b);
    expect(a.length).toBeLessThanOrEqual(MAX_ROWS);
    expect(a.length).toBe(MAX_ROWS);
    expect(generateLocalRows(fields, ALL, 0)).toEqual([]);
    expect(generateLocalRows(fields, ALL, NaN)).toEqual([]);
    expect(generateLocalRows(fields, ALL, -5)).toEqual([]);
    expect(generateLocalRows([], ALL, 10)).toEqual([]);
    expect(generateLocalRows(fields, [], 10)).toEqual([]);
  });

  it('covers every requested category even with a small count', () => {
    const rows = generateLocalRows(fields, ALL, 5);
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map(r => r.category))).toEqual(new Set(ALL));
    const two = generateLocalRows(fields, ['boundary', 'unicode'], 4);
    expect(new Set(two.map(r => r.category))).toEqual(new Set(['boundary', 'unicode']));
  });

  it('columns are aligned to the fields: every row has exactly the field names, in order', () => {
    for (const r of generateLocalRows(fields, ALL, 200)) {
      expect(Object.keys(r.values)).toEqual(['email', 'age', 'nickname']);
      for (const v of Object.values(r.values)) expect(typeof v).toBe('string');
    }
  });

  it('every non-valid row changes at most one field from the valid baseline', () => {
    const base = generateLocalRows(fields, ['valid'], 1)[0].values;
    for (const r of generateLocalRows(fields, ['boundary', 'invalid', 'unicode', 'injection-lite'], 200)) {
      const diff = Object.keys(base).filter(k => base[k] !== r.values[k]);
      expect(diff.length, r.case).toBeLessThanOrEqual(1);
    }
  });

  it('expected_status follows the validity of the case and the configured statuses', () => {
    const rows = generateLocalRows(fields, ['valid', 'invalid', 'boundary'], 200, { okStatus: 201, invalidStatus: 422 });
    for (const r of rows.filter(x => x.category === 'valid')) expect(r.expected_status).toBe(201);
    for (const r of rows.filter(x => x.category === 'invalid')) expect(r.expected_status).toBe(422);
    const overMax = rows.find(r => r.case === 'boundary: age above maximum')!;
    const atMax = rows.find(r => r.case === 'boundary: age at maximum')!;
    expect(overMax.values.age).toBe('121');
    expect(overMax.expected_status).toBe(422);
    expect(atMax.values.age).toBe('120');
    expect(atMax.expected_status).toBe(201);
    // Empty is rejected for a required field and accepted for an optional one.
    expect(rows.find(r => r.case === 'boundary: email empty')!.expected_status).toBe(422);
    expect(rows.find(r => r.case === 'boundary: nickname empty')!.expected_status).toBe(201);
    // Injection-lite payloads are expected to be rejected or sanitised.
    for (const r of generateLocalRows(fields, ['injection-lite'], 50)) expect(r.expected_status).toBe(400);
  });

  it('email and url baselines respect maxLength and minLength', () => {
    for (const max of [15, 10, 8]) {
      const f: DataGenField = { name: 'e', type: 'email', maxLength: max, required: true };
      for (let i = 0; i < 12; i++) { const v = validValue(f, i); expect(v).toMatch(/^[^@\s]+@[^@\s]+$/); expect(v.length).toBeLessThanOrEqual(max); }
    }
    for (const max of [30, 20, 15]) {
      const f: DataGenField = { name: 'u', type: 'url', maxLength: max, required: true };
      for (let i = 0; i < 12; i++) { const v = validValue(f, i); expect(v).toMatch(/^https?:\/\//); expect(v.length).toBeLessThanOrEqual(max); }
    }
    const padded = validValue({ name: 'e', type: 'email', minLength: 20, maxLength: 24, required: true }, 0);
    expect(padded.length).toBeGreaterThanOrEqual(20);
    expect(padded.length).toBeLessThanOrEqual(24);
    // Unbounded stays as before.
    expect(validValue({ name: 'e', type: 'email' }, 0)).toBe('user1@example.com');
  });

  it('respects length and numeric limits on valid values and boundaries', () => {
    const f: DataGenField = { name: 'code', type: 'string', minLength: 3, maxLength: 5, required: true };
    for (let i = 0; i < 10; i++) { const v = validValue(f, i); expect(v.length).toBeGreaterThanOrEqual(3); expect(v.length).toBeLessThanOrEqual(5); }
    const cases = fieldMutations(f, ['boundary']);
    expect(cases.find(c => c.label === 'at maximum length')!.value).toHaveLength(5);
    expect(cases.find(c => c.label === 'above maximum length')!.value).toHaveLength(6);
    expect(cases.find(c => c.label === 'below minimum length')!.valid).toBe(false);
    const n: DataGenField = { name: 'n', type: 'integer', min: 10, max: 20 };
    for (let i = 0; i < 30; i++) { const v = Number(validValue(n, i)); expect(v).toBeGreaterThanOrEqual(10); expect(v).toBeLessThanOrEqual(20); }
    expect(validValue({ name: 'k', type: 'string', enum: ['a', 'b'] }, 3)).toBe('b');
  });

  it('covers empty, null, unicode and very long values by type', () => {
    const all = generateLocalRows([{ name: 's', type: 'string' }], ALL, 200).map(r => r.values.s);
    expect(all).toContain('');
    expect(all).toContain('null');
    expect(all.some(v => /[一-鿿]/.test(v))).toBe(true);
    expect(all.some(v => v.includes('😀'))).toBe(true);
    expect(all.some(v => v.length >= 5000)).toBe(true);
    const ints = generateLocalRows([{ name: 'n', type: 'integer' }], ['boundary', 'invalid'], 200).map(r => r.values.n);
    expect(ints).toEqual(expect.arrayContaining(['', '0', '-1', '2147483647', 'abc', '1.5']));
  });

  it('stays inside input validation: no destructive, command, wait or outbound payload, no variable syntax', () => {
    const every: DataGenField[] = ['string', 'integer', 'number', 'boolean', 'email', 'date', 'datetime', 'uuid', 'url', 'unknown'].map(t => ({ name: `f_${t}`, type: t as DataGenField['type'] }));
    for (const r of generateLocalRows(every, ALL, 200)) {
      for (const v of Object.values(r.values)) {
        for (const re of OUT_OF_SCOPE) expect(re.test(v.slice(0, 1000)), `${r.case}: ${v.slice(0, 40)}`).toBe(false);
        expect(v.includes('{{')).toBe(false);
      }
    }
    for (const f of every) for (const mut of fieldMutations(f, ALL)) {
      for (const re of OUT_OF_SCOPE) expect(re.test(mut.value.slice(0, 1000)), `${f.name} ${mut.label}`).toBe(false);
    }
  });

  it('enum fields only get allowed values, a rejected one and no free-text payloads', () => {
    const f: DataGenField = { name: 'role', type: 'string', enum: ['admin', 'user'] };
    const values = generateLocalRows([f], ALL, 200).map(r => r.values.role);
    expect(values).toContain('admin');
    expect(values).toContain('__not_allowed__');
    expect(values.some(v => v.includes('<script>'))).toBe(false);
  });
});

describe('escapeCsvValue / buildCsv', () => {
  it('quotes commas, quotes, line breaks and edge whitespace', () => {
    expect(escapeCsvValue('plain')).toBe('plain');
    expect(escapeCsvValue('a,b')).toBe('"a,b"');
    expect(escapeCsvValue('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvValue('line1\nline2')).toBe('"line1\nline2"');
    expect(escapeCsvValue('cr\rx')).toBe('"cr\rx"');
    expect(escapeCsvValue('  padded ')).toBe('"  padded "');
    expect(escapeCsvValue('')).toBe('');
  });

  it('formula guard prefixes only spreadsheet-executable cells, never plain numbers, and is off by default', () => {
    for (const v of ['=1+1', '+cmd', '-cmd', '@SUM(A1)', '\tx', '=HYPERLINK("http://x")']) {
      expect(escapeCsvValue(v, { formulaGuard: true }).replace(/^"/, '').startsWith("'")).toBe(true);
      expect(escapeCsvValue(v).replace(/^"/, '').startsWith("'")).toBe(false);
    }
    for (const v of ['-1', '+5', '3.14', '-0.5', '1e308', '-2147483648']) expect(escapeCsvValue(v, { formulaGuard: true })).toBe(v);
    expect(escapeCsvValue('safe', { formulaGuard: true })).toBe('safe');
    expect(escapeCsvValue('a=b', { formulaGuard: true })).toBe('a=b');
  });

  it('builds case,expected_status first, then the fields, from structured rows only', () => {
    const rows = generateLocalRows(fields, ['valid', 'boundary'], 6);
    const csv = buildCsv(rows, ['email', 'age', 'nickname']);
    expect(csv.split('\n')[0]).toBe('case,expected_status,email,age,nickname');
    expect(csv.endsWith('\n')).toBe(true);
  });

  it('caps the rows at 200 and ignores duplicate or reserved column names', () => {
    const row = generateLocalRows(fields, ['valid'], 1)[0];
    const csv = buildCsv(Array.from({ length: 500 }, () => row), ['email', 'email', 'case', 'expected_status', 'age']);
    expect(csv.trim().split('\n')).toHaveLength(201);
    expect(csv.split('\n')[0]).toBe('case,expected_status,email,age');
  });

  it('round-trips through the runner CSV parser (csv-parse, columns, trim, skip_empty_lines)', () => {
    const rows = generateLocalRows(fields, ALL, 200);
    const csv = buildCsv(rows, ['email', 'age', 'nickname']);
    const parsed = parseCsv(csv, { columns: true, skip_empty_lines: true, trim: true }) as Array<Record<string, string>>;
    expect(parsed).toHaveLength(rows.length);
    rows.forEach((r, i) => {
      expect(parsed[i].case).toBe(r.case);
      expect(parsed[i].expected_status).toBe(String(r.expected_status));
      for (const k of Object.keys(r.values)) expect(parsed[i][k], `${r.case} / ${k}`).toBe(r.values[k]);
    });
  });

  it('keeps edge whitespace and embedded quotes/newlines intact for the runner', () => {
    const rows = [{ case: 'x', category: 'boundary' as const, expected_status: 200, values: { a: '   ', b: 'he said "no", twice\nnext' } }];
    const parsed = parseCsv(buildCsv(rows, ['a', 'b']), { columns: true, skip_empty_lines: true, trim: true }) as Array<Record<string, string>>;
    expect(parsed[0].a).toBe('   ');
    expect(parsed[0].b).toBe('he said "no", twice\nnext');
  });

  it('a row of empty values is not mistaken for an empty line', () => {
    const rows = [{ case: 'empty', category: 'boundary' as const, expected_status: 400, values: { a: '' } }];
    const parsed = parseCsv(buildCsv(rows, ['a']), { columns: true, skip_empty_lines: true, trim: true }) as Array<Record<string, string>>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0].a).toBe('');
  });

  it('the formula guard can be applied for spreadsheet downloads without touching the runner file', () => {
    const rows = [{ case: 'formula', category: 'injection-lite' as const, expected_status: 400, values: { a: '=1+1', n: '-1' } }];
    expect(buildCsv(rows, ['a', 'n'])).toContain('=1+1');
    const guarded = buildCsv(rows, ['a', 'n'], { formulaGuard: true });
    expect(guarded).toContain("'=1+1");
    expect(guarded).toContain(',-1');
  });
});

describe('inferFieldsFromItems', () => {
  const item = (over: Partial<CollectionItem['request']>): CollectionItem => ({
    id: 'i', name: 'x', request: { method: 'POST', url: { raw: '{{baseUrl}}/users/{{userId}}' }, header: [{ key: 'Authorization', value: 'Bearer {{token}}' }, { key: 'X-Id', value: '{{$guid}}' }], ...over },
  } as CollectionItem);

  it('finds the variables of URL, headers and body, with types from the JSON key', () => {
    const it1 = item({ body: { mode: 'raw', raw: '{"email": "{{userEmail}}", "age": {{years}}, "price": {{amount}}, "isActive": "{{flag}}", "createdAt": "{{created}}", "name": "{{who}}"}' } });
    const got = inferFieldsFromItems([it1]);
    const byName = Object.fromEntries(got.map(f => [f.name, f]));
    expect(Object.keys(byName)).toEqual(['baseUrl', 'userId', 'token', 'userEmail', 'years', 'amount', 'flag', 'created', 'who']);
    expect(byName.userEmail.type).toBe('email');
    expect(byName.years.type).toBe('integer');
    expect(byName.amount.type).toBe('number');
    expect(byName.flag.type).toBe('boolean');
    expect(byName.created.type).toBe('datetime');
    expect(byName.who.type).toBe('string');
    expect(byName.userId.type).toBe('unknown');
  });

  it('suggests credentials, secret variables and infrastructure names OFF, and ignores dynamic variables', () => {
    const got = inferFieldsFromItems([item({ body: { mode: 'raw', raw: '{"a": "{{custom}}"}' } })], new Set(['custom']));
    const sug = Object.fromEntries(got.map(f => [f.name, f.suggested]));
    expect(sug).toEqual({ baseUrl: false, userId: true, token: false, custom: false });
    expect(got.some(f => f.name.startsWith('$'))).toBe(false);
  });

  it('is bounded: hostile input finishes fast', () => {
    const raw = `{"a": "${'{{'.repeat(20000)}"}` + ' '.repeat(50000) + '"a"'.repeat(5000);
    const t0 = Date.now();
    inferFieldsFromItems([item({ body: { mode: 'raw', raw } })]);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('inferFieldType heuristics', () => {
    expect(inferFieldType('email')).toBe('email');
    expect(inferFieldType('user_uuid')).toBe('uuid');
    expect(inferFieldType('homepageUrl')).toBe('url');
    expect(inferFieldType('birthday')).toBe('date');
    expect(inferFieldType('page')).toBe('integer');
    expect(inferFieldType('id')).toBe('unknown');
    expect(inferFieldType('whatever', 'quantity', true)).toBe('integer');
  });
});

describe('reserved column names', () => {
  it('a variable named like a dataset column is flagged, unchecked by default, and never generated', () => {
    const it1 = { id: 'i', name: 'x', request: { method: 'POST', url: { raw: '/x/{{case}}/{{expected_status}}/{{email}}' } } } as unknown as CollectionItem;
    const got = inferFieldsFromItems([it1]);
    const byName = Object.fromEntries(got.map(f => [f.name, f]));
    expect(byName.case).toMatchObject({ reserved: true, suggested: false });
    expect(byName.expected_status).toMatchObject({ reserved: true, suggested: false });
    expect(byName.email).toMatchObject({ reserved: false, suggested: true });
    const rows = generateLocalRows([{ name: 'case', type: 'string' }, { name: 'email', type: 'email' }], ['valid', 'boundary'], 20);
    for (const r of rows) expect(Object.keys(r.values)).toEqual(['email']);
    const csv = buildCsv(rows, ['case', 'expected_status', 'email']);
    expect(csv.split('\n')[0]).toBe('case,expected_status,email');
  });
});
