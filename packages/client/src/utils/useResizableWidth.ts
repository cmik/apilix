import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';

export interface ResizableWidth {
  width: number;
  /** Props for the drag handle (a vertical separator on the right edge of the pane). */
  handleProps: {
    role: 'separator';
    'aria-orientation': 'vertical';
    'aria-valuenow': number;
    'aria-valuemin': number;
    'aria-valuemax': number;
    tabIndex: 0;
    onMouseDown: (e: ReactMouseEvent) => void;
    onKeyDown: (e: ReactKeyboardEvent) => void;
    onDoubleClick: () => void;
  };
}

const KEY_STEP = 16;

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function read(key: string, fallback: number, min: number, max: number): number {
  try {
    const n = Number(localStorage.getItem(key));
    return Number.isFinite(n) && n > 0 ? clamp(n, min, max) : fallback;
  } catch { return fallback; }
}

/**
 * The width of a pane the user can drag (mouse), nudge (arrow keys on the handle) or reset (double click),
 * kept between sessions in localStorage under `storageKey`.
 */
export function useResizableWidth(storageKey: string, initial: number, min: number, max: number): ResizableWidth {
  const [width, setWidth] = useState(() => read(storageKey, clamp(initial, min, max), min, max));
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  const latest = useRef(width);
  latest.current = width;
  // Only a width the user chose is kept: the default stays the default, so a later change of it reaches everyone.
  const chosen = useRef(false);
  const defaultWidth = clamp(initial, min, max);

  useEffect(() => {
    if (!chosen.current) return;
    try {
      if (Math.round(width) === defaultWidth) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, String(Math.round(width)));
    } catch { /* storage blocked */ }
  }, [storageKey, width, defaultWidth]);

  useEffect(() => {
    function onMove(e: MouseEvent) {
      if (!drag.current) return;
      chosen.current = true;
      setWidth(clamp(drag.current.startWidth + e.clientX - drag.current.startX, min, max));
    }
    function onUp() {
      if (!drag.current) return;
      drag.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      onUp();
    };
  }, [min, max]);

  const onMouseDown = useCallback((e: ReactMouseEvent) => {
    e.preventDefault();
    drag.current = { startX: e.clientX, startWidth: latest.current };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, []);

  const onKeyDown = useCallback((e: ReactKeyboardEvent) => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); chosen.current = true; setWidth(w => clamp(w - KEY_STEP, min, max)); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); chosen.current = true; setWidth(w => clamp(w + KEY_STEP, min, max)); }
    else if (e.key === 'Home') { e.preventDefault(); chosen.current = true; setWidth(min); }
    else if (e.key === 'End') { e.preventDefault(); chosen.current = true; setWidth(max); }
  }, [min, max]);

  const onDoubleClick = useCallback(() => { chosen.current = true; setWidth(clamp(initial, min, max)); }, [initial, min, max]);

  return {
    width,
    handleProps: { role: 'separator', 'aria-orientation': 'vertical', 'aria-valuenow': Math.round(width), 'aria-valuemin': min, 'aria-valuemax': max, tabIndex: 0, onMouseDown, onKeyDown, onDoubleClick },
  };
}
