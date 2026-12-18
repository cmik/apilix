// Pure helpers for the code editors: Tab / Shift+Tab indentation and auto-indent on Enter.
// Each returns an edit to apply to the textarea: replace value.slice(from, to) with `text`,
// then select [selStart, selEnd] (offsets in the NEW value).

export const INDENT = '  ';

export interface TextEdit {
  from: number;
  to: number;
  text: string;
  selStart: number;
  selEnd: number;
}

function lineStart(value: string, pos: number): number {
  return value.lastIndexOf('\n', pos - 1) + 1;
}

/** Tab / Shift+Tab. No selection (or one inside a line) inserts an indent / removes one; a selection over several lines indents / outdents each. */
export function indentEdit(value: string, start: number, end: number, outdent: boolean): TextEdit | null {
  const multiline = value.slice(start, end).includes('\n');
  if (!outdent && start === end) {
    return { from: start, to: end, text: INDENT, selStart: start + INDENT.length, selEnd: start + INDENT.length };
  }
  if (!outdent && !multiline) {
    // A selection inside one line is replaced by the indent, like most editors.
    return { from: start, to: end, text: INDENT, selStart: start + INDENT.length, selEnd: start + INDENT.length };
  }

  // Work on whole lines. A selection that ends at the very start of a line does not include that line.
  const first = lineStart(value, start);
  const lastPos = end > start && value[end - 1] === '\n' ? end - 1 : end;
  let lastEnd = value.indexOf('\n', lastPos);
  if (lastEnd === -1) lastEnd = value.length;
  const block = value.slice(first, lastEnd);
  const lines = block.split('\n');

  if (!outdent) {
    const text = lines.map(l => INDENT + l).join('\n');
    return { from: first, to: lastEnd, text, selStart: start + INDENT.length, selEnd: end + INDENT.length * lines.length };
  }

  const removed: number[] = [];
  const out = lines.map(l => {
    const m = l.match(/^(\t| {1,2})/);
    const n = m ? m[0].length : 0;
    removed.push(n);
    return l.slice(n);
  });
  if (removed.every(n => n === 0)) return null;
  const text = out.join('\n');
  const firstLineRemoved = removed[0];
  const total = removed.reduce((a, b) => a + b, 0);
  // The start moves back by what was removed before it on its own line, never before the line start.
  const selStart = Math.max(first, start - Math.min(firstLineRemoved, start - first));
  const selEnd = Math.max(selStart, end - total);
  return { from: first, to: lastEnd, text, selStart, selEnd };
}

/** Enter keeps the indentation of the current line, plus one level after an opening bracket (and puts a closing bracket on its own line). */
export function enterEdit(value: string, start: number, end: number): TextEdit {
  const ls = lineStart(value, start);
  const indent = (value.slice(ls, start).match(/^[ \t]*/) ?? [''])[0];
  const before = value.slice(ls, start).trimEnd();
  const opens = /[{[(]$/.test(before);
  const next = value[end];
  const closesRight = opens && /[}\])]/.test(next ?? '') && ((before.endsWith('{') && next === '}') || (before.endsWith('[') && next === ']') || (before.endsWith('(') && next === ')'));
  const inner = indent + (opens ? INDENT : '');
  if (closesRight) {
    const text = `\n${inner}\n${indent}`;
    const caret = start + 1 + inner.length;
    return { from: start, to: end, text, selStart: caret, selEnd: caret };
  }
  const text = `\n${inner}`;
  const caret = start + text.length;
  return { from: start, to: end, text, selStart: caret, selEnd: caret };
}
