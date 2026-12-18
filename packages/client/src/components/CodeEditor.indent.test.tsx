// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import CodeEditor from './CodeEditor';

afterEach(() => cleanup());

function Harness({ initial }: { initial: string }) {
  const [v, setV] = useState(initial);
  return <CodeEditor aria-label="code" language="javascript" value={v} onChange={e => setV(e.target.value)} />;
}

describe('CodeEditor keyboard', () => {
  it('Escape then Shift+Tab also leaves the editor', async () => {
    render(<><button>prev</button><Harness initial="ab" /></>);
    const ta = screen.getByLabelText('code') as HTMLTextAreaElement;
    ta.focus();
    await userEvent.keyboard('{Escape}{Shift>}{Tab}{/Shift}');
    expect(ta.value).toBe('ab');
    expect(screen.getByText('prev')).toHaveFocus();
  });

  it('applies the edit through the browser insertText command when it exists', async () => {
    const exec = vi.fn(() => true);
    (document as unknown as { execCommand: typeof exec }).execCommand = exec;
    try {
      render(<Harness initial="ab" />);
      const ta = screen.getByLabelText('code') as HTMLTextAreaElement;
      ta.focus();
      ta.setSelectionRange(1, 1);
      await userEvent.keyboard('{Tab}');
      expect(exec).toHaveBeenCalledWith('insertText', false, '  ');
    } finally {
      delete (document as unknown as { execCommand?: unknown }).execCommand;
    }
  });

  it('Tab inserts an indent instead of leaving the field', async () => {
    render(<Harness initial="ab" />);
    const ta = screen.getByLabelText('code') as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(1, 1);
    await userEvent.keyboard('{Tab}');
    expect(ta.value).toBe('a  b');
    expect(ta).toHaveFocus();
  });

  it('Shift+Tab removes an indent', async () => {
    render(<Harness initial="  abc" />);
    const ta = screen.getByLabelText('code') as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(5, 5);
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    expect(ta.value).toBe('abc');
  });

  it('Enter keeps the indentation and opens a level after a bracket', async () => {
    render(<Harness initial="  if (x) {" />);
    const ta = screen.getByLabelText('code') as HTMLTextAreaElement;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    await userEvent.keyboard('{Enter}');
    expect(ta.value).toBe('  if (x) {\n    ');
  });

  it('Escape then Tab moves the focus out (no keyboard trap)', async () => {
    render(<><Harness initial="ab" /><button>next</button></>);
    const ta = screen.getByLabelText('code') as HTMLTextAreaElement;
    ta.focus();
    await userEvent.keyboard('{Escape}{Tab}');
    expect(ta.value).toBe('ab');
    expect(screen.getByText('next')).toHaveFocus();
  });
});
