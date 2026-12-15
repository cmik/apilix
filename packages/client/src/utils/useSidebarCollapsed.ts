import { useCallback, useState } from 'react';

export const SIDEBAR_COLLAPSED_KEY = 'apilix_sidebar_collapsed';

function read(): boolean {
  try { return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'; } catch { return false; }
}

/** Whether the left panel (workspace, collections, history...) is folded away; remembered between sessions. */
export function useSidebarCollapsed(): { collapsed: boolean; setCollapsed: (v: boolean) => void; toggle: () => void } {
  const [collapsed, setState] = useState<boolean>(read);
  const setCollapsed = useCallback((v: boolean) => {
    setState(v);
    try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, v ? '1' : '0'); } catch { /* storage blocked: stays for this session */ }
  }, []);
  const toggle = useCallback(() => {
    setState(prev => {
      const next = !prev;
      try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? '1' : '0'); } catch { /* ignore */ }
      return next;
    });
  }, []);
  return { collapsed, setCollapsed, toggle };
}
