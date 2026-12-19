// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import MongoPanel from './MongoPanel';

afterEach(() => cleanup());

const cfg = (script: string) => JSON.stringify({ operation: 'script', script });

describe('MongoPanel script operation', () => {
  it('colours the script and keeps it editable', () => {
    const onChange = vi.fn();
    const { container } = render(
      <MongoPanel value={cfg("const n = await db.collection('users').countDocuments();\nresult = n;")} onChange={onChange} />
    );
    const overlay = container.querySelector('.code-highlight');
    expect(overlay?.querySelector('.token.keyword')?.textContent).toBe('const');
    expect(overlay?.querySelector('.token.string')?.textContent).toBe("'users'");
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: 'result = 1;' } });
    expect(JSON.parse(onChange.mock.calls.at(-1)![0]).script).toBe('result = 1;');
  });

  it('Enter keeps the indentation of the line (auto-indent)', () => {
    const onChange = vi.fn();
    const { container } = render(<MongoPanel value={cfg('if (a) {')} onChange={onChange} />);
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    ta.setSelectionRange(8, 8);
    expect(fireEvent.keyDown(ta, { key: 'Enter' })).toBe(false);
    expect(JSON.parse(onChange.mock.calls.at(-1)![0]).script).toBe('if (a) {\n  ');
  });
});
