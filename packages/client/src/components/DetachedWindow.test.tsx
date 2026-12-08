// @vitest-environment jsdom

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';
import DetachedWindow from './DetachedWindow';

afterEach(cleanup);

/** A real second window (an iframe has its own document and view), with a `closed` flag we control. */
function fakeWindow() {
  const frame = document.body.appendChild(document.createElement('iframe'));
  return { document: frame.contentDocument!, closed: false, close: vi.fn() } as unknown as Window & { closed: boolean };
}

describe('DetachedWindow', () => {
  it('renders into the other document, handles its events, and reports when it is closed', async () => {
    const win = fakeWindow();
    const onClosed = vi.fn();
    const onClick = vi.fn();
    const view = render(<DetachedWindow win={win} title="Activity" theme="light" onClosed={onClosed}><button onClick={onClick}>{'<img src=x>'}</button></DetachedWindow>);
    const button = await waitFor(() => { const b = win.document.querySelector('button'); expect(b).not.toBeNull(); return b!; });
    expect(win.document.title).toBe('Activity');
    expect(win.document.documentElement.classList.contains('light')).toBe(true);
    expect(button.textContent).toBe('<img src=x>');
    expect(win.document.querySelector('img')).toBeNull();
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalled();
    (win as { closed: boolean }).closed = true;
    await waitFor(() => expect(onClosed).toHaveBeenCalled(), { timeout: 2000 });
    view.unmount();
    expect(win.document.querySelector('button')).toBeNull();
  });
});
