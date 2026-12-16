// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useResizableWidth } from './useResizableWidth';

const KEY = 'test_width';
beforeEach(() => localStorage.clear());

const drag = (result: { current: ReturnType<typeof useResizableWidth> }, from: number, to: number) => {
  act(() => result.current.handleProps.onMouseDown({ preventDefault() {}, clientX: from } as never));
  act(() => { document.dispatchEvent(new MouseEvent('mousemove', { clientX: to })); });
  act(() => { document.dispatchEvent(new MouseEvent('mouseup')); });
};

describe('useResizableWidth', () => {
  it('starts at the default, follows a drag within the limits, and remembers the width', () => {
    const { result, unmount } = renderHook(() => useResizableWidth(KEY, 320, 200, 560));
    expect(result.current.width).toBe(320);
    drag(result, 300, 380);
    expect(result.current.width).toBe(400);
    drag(result, 300, 5000);
    expect(result.current.width).toBe(560);
    drag(result, 300, -5000);
    expect(result.current.width).toBe(200);
    unmount();
    expect(renderHook(() => useResizableWidth(KEY, 320, 200, 560)).result.current.width).toBe(200);
  });

  it('ignores mouse moves when no drag started', () => {
    const { result } = renderHook(() => useResizableWidth(KEY, 320, 200, 560));
    act(() => { document.dispatchEvent(new MouseEvent('mousemove', { clientX: 9999 })); });
    expect(result.current.width).toBe(320);
  });

  it('moves with the arrow keys, Home and End, and resets on double click', () => {
    const { result } = renderHook(() => useResizableWidth(KEY, 320, 200, 560));
    const key = (k: string) => act(() => result.current.handleProps.onKeyDown({ key: k, preventDefault() {} } as never));
    key('ArrowRight'); expect(result.current.width).toBe(336);
    key('ArrowLeft'); key('ArrowLeft'); expect(result.current.width).toBe(304);
    key('Home'); expect(result.current.width).toBe(200);
    key('End'); expect(result.current.width).toBe(560);
    act(() => result.current.handleProps.onDoubleClick());
    expect(result.current.width).toBe(320);
  });

  it('ignores a stored width that is garbage and clamps one outside the limits', () => {
    localStorage.setItem(KEY, 'abc');
    expect(renderHook(() => useResizableWidth(KEY, 320, 200, 560)).result.current.width).toBe(320);
    localStorage.setItem(KEY, '9000');
    expect(renderHook(() => useResizableWidth(KEY, 320, 200, 560)).result.current.width).toBe(560);
  });

  it('stores nothing until the user changes the width, and forgets it again when it is back to the default', () => {
    const { result } = renderHook(() => useResizableWidth(KEY, 320, 200, 560));
    expect(localStorage.getItem(KEY)).toBeNull();
    act(() => result.current.handleProps.onKeyDown({ key: 'ArrowRight', preventDefault() {} } as never));
    expect(localStorage.getItem(KEY)).toBe('336');
    act(() => result.current.handleProps.onDoubleClick());
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});
