import { useCallback, useEffect, useState } from 'react';

export const SIDEBAR_COLLAPSED_KEY = 'apilix_sidebar_collapsed';

function read(): boolean {
  try { return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'; } catch { return false; }
}

/** Whether the left panel (workspace, collections, history...) is folded away; remembered between sessions. */
export function useSidebarCollapsed(): { collapsed: boolean; setCollapsed: (v: boolean) => void; toggle: () => void } {
  const [collapsed, setCollapsed] = useState<boolean>(read);
  useEffect(() => {
    try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0'); } catch { /* storage blocked: stays for this session */ }
  }, [collapsed]);
  const toggle = useCallback(() => setCollapsed(prev => !prev), []);
  return { collapsed, setCollapsed, toggle };
}
