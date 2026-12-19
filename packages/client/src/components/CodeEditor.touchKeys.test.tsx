// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';
import { useState } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import CodeEditor from './CodeEditor';

afterEach(() => cleanup());

function Harness({ initial, readOnly }: { initial: string; readOnly?: boolean }) {
  const [v, setV] = useState(initial);
  return <CodeEditor aria-label="code" language="javascript" value={v} readOnly={readOnly} onChange={e => setV(e.target.value)} />;
}

describe('CodeEditor on-screen keys (touch screens)', () => {
  it('inserts a bracket at the cursor', async () => {
    render(<Harness initial="ab" />);
    const ta = screen.getByLabelText('code') as HTMLTextAreaElement;
    await userEvent.click(ta);
    ta.setSelectionRange(1, 1);
    await userEvent.click(screen.getByRole('button', { name: 'Insert {' }));
    expect(ta.value).toBe('a{b');
  });

  it('Tab and the outdent key indent and outdent the line', async () => {
    render(<Harness initial="x" />);
    const ta = screen.getByLabelText('code') as HTMLTextAreaElement;
    await userEvent.click(ta);
    ta.setSelectionRange(0, 0);
    await userEvent.click(screen.getByRole('button', { name: 'Indent' }));
    expect(ta.value).toBe('  x');
    await userEvent.click(screen.getByRole('button', { name: 'Outdent' }));
    expect(ta.value).toBe('x');
  });

  it('Done closes the keyboard (blurs the editor)', async () => {
    render(<Harness initial="x" />);
    const ta = screen.getByLabelText('code') as HTMLTextAreaElement;
    await userEvent.click(ta);
    await userEvent.click(screen.getByRole('button', { name: 'Close the keyboard' }));
    expect(ta).not.toHaveFocus();
  });

  it('has no key row on a read-only editor, shows it only while focused, and hides it without a touch screen', async () => {
    const { unmount } = render(<Harness initial="x" readOnly />);
    expect(screen.queryByTestId('code-editor-keys')).toBeNull();
    unmount();
    render(<Harness initial="x" />);
    expect(screen.queryByTestId('code-editor-keys')).toBeNull(); // only while the editor has the focus
    await userEvent.click(screen.getByLabelText('code'));
    // Shown only under (pointer: coarse): the class keeps it out of the way on a desktop.
    expect(await screen.findByTestId('code-editor-keys').then(e => e.className)).toContain('hidden');
  });
});
