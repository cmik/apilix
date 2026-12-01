import { describe, it, expect } from 'vitest';
import { formatValueForCopy, formatFieldForCopy, getFieldName } from './jsonCopy';

describe('formatValueForCopy', () => {
  it('copies strings without quotes', () => expect(formatValueForCopy('héllo "x"')).toBe('héllo "x"'));
  it('copies numbers, booleans and null as JSON', () => {
    expect(formatValueForCopy(42)).toBe('42');
    expect(formatValueForCopy(false)).toBe('false');
    expect(formatValueForCopy(null)).toBe('null');
  });
  it('pretty-prints objects and arrays', () => {
    expect(formatValueForCopy({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(formatValueForCopy([1])).toBe('[\n  1\n]');
  });
});

describe('formatFieldForCopy', () => {
  it('formats a string field as a JSON pair', () => expect(formatFieldForCopy(['user', 'name'], 'Ann "A"')).toBe('"name": "Ann \\"A\\""'));
  it('formats other leaves', () => {
    expect(formatFieldForCopy(['count'], 3)).toBe('"count": 3');
    expect(formatFieldForCopy(['x'], null)).toBe('"x": null');
  });
  it('has no field for the root or array items', () => {
    expect(formatFieldForCopy([], 1)).toBeNull();
    expect(formatFieldForCopy(['items', 0], 'a')).toBeNull();
    expect(getFieldName(['items', 0])).toBeNull();
  });
});
