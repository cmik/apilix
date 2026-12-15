// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useSidebarCollapsed, SIDEBAR_COLLAPSED_KEY } from './useSidebarCollapsed';

beforeEach(() => localStorage.clear());

describe('useSidebarCollapsed', () => {
  it('starts open, toggles, and remembers the choice', () => {
    const { result, unmount } = renderHook(() => useSidebarCollapsed());
    expect(result.current.collapsed).toBe(false);
    act(() => result.current.toggle());
    expect(result.current.collapsed).toBe(true);
    expect(localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe('1');
    unmount();
    expect(renderHook(() => useSidebarCollapsed()).result.current.collapsed).toBe(true);
  });

  it('opens again with setCollapsed(false)', () => {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, '1');
    const { result } = renderHook(() => useSidebarCollapsed());
    act(() => result.current.setCollapsed(false));
    expect(result.current.collapsed).toBe(false);
    expect(localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe('0');
  });
});
