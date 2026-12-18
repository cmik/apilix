import { describe, expect, it } from 'vitest';
import { enterEdit, indentEdit, type TextEdit } from './editorIndent';

function apply(value: string, e: TextEdit) {
  const v = value.slice(0, e.from) + e.text + value.slice(e.to);
  return { v, sel: [e.selStart, e.selEnd] };
}

describe('indentEdit', () => {
  it('Tab without selection inserts two spaces at the caret', () => {
    const r = apply('ab', indentEdit('ab', 1, 1, false)!);
    expect(r.v).toBe('a  b');
    expect(r.sel).toEqual([3, 3]);
  });

  it('Tab on a selection inside one line indents the line and keeps the selection', () => {
    const r = apply('hello', indentEdit('hello', 1, 3, false)!);
    expect(r.v).toBe('  hello');
    expect(r.sel).toEqual([3, 5]);
  });

  it('a leading empty line does not shift the selection (caret at offset 0)', () => {
    const value = '\nfoo\nbar';
    const r = apply(value, indentEdit(value, 0, value.length, false)!);
    expect(r.v).toBe('  \n  foo\n  bar');
    expect(r.sel[0]).toBe(2);
  });

  it('Tab on several lines indents each of them and keeps the selection', () => {
    const value = 'a\nb\nc';
    const r = apply(value, indentEdit(value, 0, 3, false)!); // "a\nb"
    expect(r.v).toBe('  a\n  b\nc');
    expect(r.sel).toEqual([2, 7]);
  });

  it('a selection ending at the start of a line does not indent that line', () => {
    const value = 'a\nb\nc';
    expect(apply(value, indentEdit(value, 0, 4, false)!).v).toBe('  a\n  b\nc');
  });

  it('Shift+Tab removes up to one indent from each line, and a tab', () => {
    const value = '    a\n  b\n\tc\nd';
    const r = apply(value, indentEdit(value, 0, value.length, true)!);
    expect(r.v).toBe('  a\nb\nc\nd');
  });

  it('Shift+Tab with nothing to remove does nothing', () => {
    expect(indentEdit('a\nb', 0, 3, true)).toBeNull();
  });

  it('Shift+Tab with the caret in an indented line outdents that line and moves the caret back', () => {
    const value = '  abc';
    const r = apply(value, indentEdit(value, 4, 4, true)!);
    expect(r.v).toBe('abc');
    expect(r.sel).toEqual([2, 2]);
  });
});

describe('enterEdit', () => {
  it('keeps the indentation of the line', () => {
    const value = '  foo';
    const r = apply(value, enterEdit(value, 5, 5));
    expect(r.v).toBe('  foo\n  ');
    expect(r.sel).toEqual([8, 8]);
  });

  it('adds one level after an opening bracket', () => {
    const value = 'if (x) {';
    const r = apply(value, enterEdit(value, value.length, value.length));
    expect(r.v).toBe('if (x) {\n  ');
  });

  it('puts the closing bracket on its own line when Enter is pressed between a pair', () => {
    const value = '  f({})';
    const caret = 5; // between { and }
    const r = apply(value, enterEdit(value, caret, caret));
    expect(r.v).toBe('  f({\n    \n  })');
    expect(r.sel).toEqual([10, 10]);
  });

  it('replaces the selection', () => {
    const value = 'ab cd';
    expect(apply(value, enterEdit(value, 2, 3)).v).toBe('ab\ncd');
  });
});
