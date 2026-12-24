import { useState, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useApp } from '../store';
import type { RequestTab } from '../types';
import { renameItemById, findItemInTree, REVEAL_IN_TREE_EVENT } from '../utils/treeHelpers';
import { SHOW_SIDEBAR_EVENT } from '../utils/useSidebarCollapsed';
import ConfirmModal from './ConfirmModal';

const METHOD_COLORS: Record<string, string> = {
  GET: 'text-green-400',
  POST: 'text-blue-400',
  PUT: 'text-yellow-400',
  PATCH: 'text-orange-400',
  DELETE: 'text-red-400',
  HEAD: 'text-purple-400',
  OPTIONS: 'text-slate-400',
};

interface TabBarProps {
  /** Set of tab ids that have unsaved changes (tracked by RequestBuilder) */
  dirtyIds: ReadonlySet<string>;
}

// ── MenuItem ──────────────────────────────────────────────────────────────────

function MenuItem({
  icon,
  label,
  onClick,
  disabled = false,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      disabled={disabled}
      onMouseDown={e => e.preventDefault()}
      onClick={disabled ? undefined : onClick}
      className={`w-full flex items-center gap-2.5 px-3 py-1.5 text-left text-xs transition-colors ${
        disabled
          ? 'text-slate-600 cursor-not-allowed'
          : 'text-slate-300 hover:bg-slate-700 hover:text-slate-100 cursor-pointer'
      }`}
    >
      <span className="w-3.5 h-3.5 shrink-0 text-slate-500 flex items-center justify-center">
        {icon}
      </span>
      {label}
    </button>
  );
}

// ── TabContextMenu ────────────────────────────────────────────────────────────

interface TabContextMenuProps {
  tabId: string;
  tabIndex: number;
  isDirty: boolean;
  isActive: boolean;
  totalTabs: number;
  hasDirtyTabs: boolean;
  pos: { x: number; y: number };
  onClose: () => void;
  onSave: () => void;
  onSaveAs: () => void;
  onSaveAll: () => void;
  onRename: () => void;
  onDuplicate: () => void;
  onCloseSaved: () => void;
  onCloseAllToRight: () => void;
  onCloseOthers: () => void;
  onShowInTree: () => void;
  onCloseAll: () => void;
  hasCloseAllTarget: boolean;
  isOrphan: boolean;
}

function TabContextMenu({
  tabIndex,
  isDirty,
  isActive,
  totalTabs,
  hasDirtyTabs,
  pos,
  onClose,
  onSave,
  onSaveAs,
  onSaveAll,
  onRename,
  onDuplicate,
  onCloseSaved,
  onCloseAllToRight,
  onCloseOthers,
  onShowInTree,
  onCloseAll,
  hasCloseAllTarget,
  isOrphan,
}: TabContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const menuWidth = 224;
  const menuHeight = 340; // approximate height including new items
  const adjustedX = Math.min(pos.x, window.innerWidth - menuWidth - 8);
  const adjustedY = Math.min(pos.y, window.innerHeight - menuHeight - 8);

  useEffect(() => {
    function onDown(e: MouseEvent) {
      if (!menuRef.current?.contains(e.target as Node)) onClose();
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  // "Close saved" is only disabled when the tab is dirty AND not active
  // (non-active dirty tabs can't be saved without activating them first)
  const closeSavedDisabled = isDirty && !isActive;

  return createPortal(
    <div
      ref={menuRef}
      style={{ position: 'fixed', top: adjustedY, left: adjustedX, zIndex: 9999 }}
      className="animate-menu-enter w-56 bg-slate-800 border border-slate-600 rounded-lg shadow-2xl overflow-hidden py-1"
    >
      <MenuItem
        icon={
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M16.5 12 12 16.5m0 0L7.5 12m4.5 4.5V3" />
          </svg>
        }
        label="Save"
        onClick={onSave}
        disabled={!isDirty}
      />
      <MenuItem
        icon={
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 13.5l3 3m0 0 3-3m-3 3v-6m1.06-4.19-2.12-2.12a1.5 1.5 0 0 0-1.061-.44H4.5A2.25 2.25 0 0 0 2.25 6v12a2.25 2.25 0 0 0 2.25 2.25h15A2.25 2.25 0 0 0 21.75 18V9a2.25 2.25 0 0 0-2.25-2.25h-5.379a1.5 1.5 0 0 1-1.06-.44z" />
          </svg>
        }
        label="Save As…"
        onClick={onSaveAs}
      />
      <MenuItem
        icon={
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 3.75H6.912a2.25 2.25 0 0 0-2.15 1.588L2.35 13.177a2.25 2.25 0 0 0-.1.661V18a2.25 2.25 0 0 0 2.25 2.25h15A2.25 2.25 0 0 0 21.75 18v-4.162c0-.224-.034-.447-.1-.661L19.24 5.338a2.25 2.25 0 0 0-2.15-1.588H15M2.25 13.5h3.86a2.25 2.25 0 0 1 2.012 1.244l.256.512a2.25 2.25 0 0 0 2.013 1.244h3.218a2.25 2.25 0 0 0 2.013-1.244l.256-.512a2.25 2.25 0 0 1 2.013-1.244h3.859M12 3v8.25m0 0-3-3m3 3 3-3" />
          </svg>
        }
        label="Save All"
        onClick={onSaveAll}
        disabled={!hasDirtyTabs}
      />
      <div className="my-1 border-t border-slate-700" />
      <MenuItem
        icon={
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 3.487a2.25 2.25 0 1 1 3.182 3.182L7.5 19.213l-4.5 1.318 1.318-4.5L16.862 3.487z" />
          </svg>
        }
        label="Rename"
        onClick={onRename}
      />
      <MenuItem
        icon={
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 17.25v3.375c0 .621-.504 1.125-1.125 1.125h-9.75a1.125 1.125 0 0 1-1.125-1.125V7.875c0-.621.504-1.125 1.125-1.125H6.75a9.06 9.06 0 0 1 1.5.124m7.5 10.376h3.375c.621 0 1.125-.504 1.125-1.125V11.25c0-4.46-3.243-8.161-7.5-8.876a9.06 9.06 0 0 0-1.5-.124H9.375c-.621 0-1.125.504-1.125 1.125v3.5m7.5 10.375H9.375a1.125 1.125 0 0 1-1.125-1.125v-9.25m12 6.625v-1.875a3.375 3.375 0 0 0-3.375-3.375h-1.5a1.125 1.125 0 0 1-1.125-1.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H9.75" />
          </svg>
        }
        label="Duplicate"
        onClick={onDuplicate}
      />
      <MenuItem
        icon={
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z" />
          </svg>
        }
        label="Show in tree view"
        onClick={onShowInTree}
        disabled={isOrphan}
      />
      <div className="my-1 border-t border-slate-700" />
      <MenuItem
        icon={
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75 11.25 15 15 9.75M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z" />
          </svg>
        }
        label={closeSavedDisabled ? 'Save and close (activate tab first)' : 'Save and close'}
        onClick={onCloseSaved}
        disabled={closeSavedDisabled}
      />
      <MenuItem
        icon={
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 4.5 21 12m0 0-7.5 7.5M21 12H3" />
          </svg>
        }
        label="Close all to the right"
        onClick={onCloseAllToRight}
        disabled={tabIndex >= totalTabs - 1}
      />
      <MenuItem
        icon={
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
          </svg>
        }
        label="Close others"
        onClick={onCloseOthers}
        disabled={totalTabs <= 1}
      />
      <MenuItem
        icon={
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 9V4.5M9 9H4.5M9 9 3.75 3.75M9 15v4.5M9 15H4.5M9 15l-5.25 5.25M15 9h4.5M15 9V4.5M15 9l5.25-5.25M15 15h4.5M15 15v4.5m0-4.5 5.25 5.25" />
          </svg>
        }
        label="Close all"
        onClick={onCloseAll}
        disabled={!hasCloseAllTarget}
      />
    </div>,
    document.body
  );
}

// ── Tab ───────────────────────────────────────────────────────────────────────

function Tab({
  tab,
  isActive,
  isDirty,
  isDragging,
  isRenaming,
  onActivate,
  onPromote,
  onClose,
  onRename,
  onStartRename,
  onCancelRename,
  onOpenMenu,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: {
  tab: RequestTab;
  isActive: boolean;
  isDirty: boolean;
  isDragging: boolean;
  isRenaming: boolean;
  onActivate: () => void;
  onPromote: () => void;
  onClose: (e: React.MouseEvent) => void;
  onRename: (newName: string) => void;
  onStartRename: () => void;
  onCancelRename: () => void;
  onOpenMenu: (e: React.MouseEvent, usePointer?: boolean) => void;
  onDragStart: (e: React.DragEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
  onDragEnd: () => void;
}) {
  const method = tab.item.request?.method?.toUpperCase() ?? 'GET';
  const methodColor = METHOD_COLORS[method] ?? 'text-slate-400';
  const name = tab.item.name;

  // Local rename input value — reset whenever rename mode starts
  const [renameVal, setRenameVal] = useState(name);
  useEffect(() => {
    if (isRenaming) setRenameVal(name);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isRenaming]);

  function commitRename() {
    const trimmed = renameVal.trim();
    if (trimmed && trimmed !== name) onRename(trimmed);
    else onCancelRename();
  }

  return (
    <div
      draggable
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      onClick={isRenaming ? undefined : (isActive ? (tab.isPreview ? onPromote : onOpenMenu) : onActivate)}
      onContextMenu={e => { e.preventDefault(); onOpenMenu(e, true); }}
      onMouseDown={e => { if (e.button === 1) { e.preventDefault(); onClose(e as unknown as React.MouseEvent); } }}
      className={`group relative flex items-center gap-1.5 px-3 py-0 h-full cursor-grab select-none shrink-0 border-r border-slate-800 transition-colors ${
        isRenaming ? 'max-w-[260px]' : 'max-w-[200px]'
      } ${isDragging ? 'opacity-40' : ''} ${
        isActive
          ? 'bg-slate-950 text-slate-100 after:absolute after:bottom-0 after:left-0 after:right-0 after:h-0.5 after:bg-orange-500'
          : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
      }`}
      title={isRenaming ? undefined : name}
    >
      <span className={`text-[10px] font-bold shrink-0 ${methodColor}`}>{method.slice(0, 4)}</span>

      {isRenaming ? (
        <input
          autoFocus
          value={renameVal}
          onChange={e => setRenameVal(e.target.value)}
          onBlur={commitRename}
          onKeyDown={e => {
            if (e.key === 'Enter') { e.preventDefault(); commitRename(); }
            if (e.key === 'Escape') { e.preventDefault(); onCancelRename(); }
          }}
          onClick={e => e.stopPropagation()}
          className="flex-1 min-w-0 bg-slate-700 border border-orange-500 rounded px-1.5 py-0 text-xs text-slate-100 focus:outline-none"
        />
      ) : (
        <>
          <span className={`truncate text-xs min-w-0 flex-1${tab.isPreview ? ' italic' : ''}`}>{name}</span>

          {/* Pencil rename button (hover-only) */}
          <button
            onClick={e => { e.stopPropagation(); onStartRename(); }}
            className="w-3.5 h-3.5 shrink-0 flex items-center justify-center text-slate-600 hover:text-slate-300 opacity-0 group-hover:opacity-100 transition-opacity"
            title="Rename"
          >
            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 3.487a2.25 2.25 0 1 1 3.182 3.182L7.5 19.213l-4.5 1.318 1.318-4.5L16.862 3.487z" />
            </svg>
          </button>

          {/* Chevron hint on active tab — shows menu is available; hidden on hover to give room for other buttons */}
          {isActive && (
            <span className="w-2.5 h-2.5 shrink-0 text-slate-600 flex items-center justify-center pointer-events-none group-hover:hidden">
              <svg viewBox="0 0 24 24" fill="currentColor">
                <path d="M7 10l5 5 5-5z" />
              </svg>
            </span>
          )}

          {/* Dirty dot or close button */}
          {isDirty ? (
            <span
              className="w-2 h-2 rounded-full bg-orange-400 shrink-0 group-hover:hidden"
              title="Unsaved changes"
            />
          ) : null}
          <button
            onClick={e => { e.stopPropagation(); onClose(e); }}
            className={`w-4 h-4 shrink-0 rounded flex items-center justify-center text-slate-600 hover:text-slate-200 hover:bg-slate-700 transition-colors ${
              isDirty ? 'hidden group-hover:flex' : 'opacity-0 group-hover:opacity-100'
            }`}
            title="Close tab"
          >
            <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </>
      )}
    </div>
  );
}

export default function TabBar({ dirtyIds }: TabBarProps) {
  const { state, dispatch } = useApp();
  const { tabs, activeTabId, whatsNew } = state;
  // the request tab on screen: none while "What's new" is
  const shownTabId = whatsNew?.active ? null : activeTabId;

  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [insertBefore, setInsertBefore] = useState<number | null>(null);
  const [pendingCloseTabId, setPendingCloseTabId] = useState<string | null>(null);

  // Lifted rename state (controlled externally so context menu can trigger it)
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);

  // Context menu state
  const [menuState, setMenuState] = useState<{
    tabId: string;
    pos: { x: number; y: number };
  } | null>(null);

  // Scroll navigation state
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const wheelVelocityRef = useRef(0);
  const wheelRafRef = useRef<number | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [showScrollButtons, setShowScrollButtons] = useState(false);

  const updateScrollState = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const { scrollLeft, scrollWidth, clientWidth } = el;
    const hasOverflow = scrollWidth > clientWidth + 1;
    setShowScrollButtons(hasOverflow);
    setCanScrollLeft(scrollLeft > 0);
    setCanScrollRight(scrollLeft < scrollWidth - clientWidth - 1);
  }, []);

  // Re-check when tab list changes (tabs added/removed/reordered)
  useEffect(() => {
    const raf = requestAnimationFrame(updateScrollState);
    return () => cancelAnimationFrame(raf);
  }, [tabs, whatsNew, updateScrollState]);

  // Scroll the active tab into view whenever the active tab changes
  useEffect(() => {
    if (!activeTabId || !scrollContainerRef.current) return;
    const el = scrollContainerRef.current.querySelector<HTMLElement>(`[data-tab-id="${activeTabId}"]`);
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId]);

  useEffect(() => {
    if (whatsNew?.active) scrollContainerRef.current?.scrollTo?.({ left: 0 });
  }, [whatsNew?.active]);

  // Re-check on container resize (window resize, panel resizing, etc.)
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const observer = new ResizeObserver(updateScrollState);
    observer.observe(el);
    return () => observer.disconnect();
  }, [updateScrollState]);

  // Mouse-wheel horizontal scroll with inertia
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    function onWheel(e: WheelEvent) {
      e.preventDefault();
      // Prefer horizontal delta (trackpad swipe); fall back to vertical
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      wheelVelocityRef.current += delta * 0.8;

      if (wheelRafRef.current !== null) return; // loop already running

      function step() {
        const container = scrollContainerRef.current;
        if (!container) { wheelRafRef.current = null; return; }
        const v = wheelVelocityRef.current;
        if (Math.abs(v) < 0.5) {
          wheelVelocityRef.current = 0;
          wheelRafRef.current = null;
          return;
        }
        container.scrollLeft += v;
        wheelVelocityRef.current *= 0.85; // friction coefficient
        updateScrollState();
        wheelRafRef.current = requestAnimationFrame(step);
      }
      wheelRafRef.current = requestAnimationFrame(step);
    }

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      if (wheelRafRef.current !== null) {
        cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = null;
      }
    };
  }, [updateScrollState]); // eslint-disable-line react-hooks/exhaustive-deps

  function handleScrollLeft() {
    scrollContainerRef.current?.scrollBy({ left: -200, behavior: 'smooth' });
  }

  function handleScrollRight() {
    scrollContainerRef.current?.scrollBy({ left: 200, behavior: 'smooth' });
  }

  // ── Context menu helpers ──────────────────────────────────────────────────

  function openMenu(tabId: string, e: React.MouseEvent, usePointer = false) {
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setMenuState({
      tabId,
      pos: usePointer
        ? { x: e.clientX, y: e.clientY + 4 }
        : { x: rect.left, y: rect.bottom + 2 },
    });
  }

  function handleMenuRename(tabId: string) {
    setMenuState(null);
    setRenamingTabId(tabId);
  }

  function handleMenuDuplicate(tabId: string) {
    setMenuState(null);
    dispatch({ type: 'DUPLICATE_TAB', payload: tabId });
  }

  function handleMenuCloseSaved(tabId: string) {
    setMenuState(null);
    const tab = tabs.find(t => t.id === tabId);
    const isOrphaned = !tab?.collectionId;
    if (isOrphaned && dirtyIds.has(tabId) && tabId === activeTabId) {
      // Dirty orphaned tab: prompt the user to save to a collection first, then close
      document.dispatchEvent(new CustomEvent('apilix:save-close'));
      return;
    }
    if (dirtyIds.has(tabId)) {
      // Save only works reliably for the active tab (RequestBuilder listens to apilix:save-close)
      if (tabId === activeTabId) {
        document.dispatchEvent(new CustomEvent('apilix:save-close'));
        // Use rAF to wait for one render cycle after the save updates dirty state
        requestAnimationFrame(() => dispatch({ type: 'CLOSE_TAB', payload: tabId }));
      }
      return;
    }
    dispatch({ type: 'CLOSE_TAB', payload: tabId });
  }

  function handleMenuCloseAllToRight(tabId: string) {
    setMenuState(null);
    const idx = tabs.findIndex(t => t.id === tabId);
    tabs.slice(idx + 1)
      .filter(t => !dirtyIds.has(t.id))
      .forEach(t => dispatch({ type: 'CLOSE_TAB', payload: t.id }));
  }

  function handleMenuCloseOthers(tabId: string) {
    setMenuState(null);
    tabs.filter(t => t.id !== tabId && !dirtyIds.has(t.id))
      .forEach(t => dispatch({ type: 'CLOSE_TAB', payload: t.id }));
  }

  function handleMenuShowInTree(tabId: string) {
    setMenuState(null);
    const tab = tabs.find(t => t.id === tabId);
    if (!tab?.collectionId || !tab?.item.id) return;
    dispatch({ type: 'SET_VIEW', payload: 'request' });
    // A folded side panel opens first; the reveal waits for it to be on screen, or the row cannot scroll into view.
    document.dispatchEvent(new CustomEvent(SHOW_SIDEBAR_EVENT));
    const detail = { collectionId: tab.collectionId, itemId: tab.item.id };
    requestAnimationFrame(() => document.dispatchEvent(new CustomEvent(REVEAL_IN_TREE_EVENT, { detail })));
  }

  function handleMenuCloseAll() {
    setMenuState(null);
    tabs.filter(t => !dirtyIds.has(t.id))
      .forEach(t => dispatch({ type: 'CLOSE_TAB', payload: t.id }));
  }

  function handleMenuSave(tabId: string) {
    setMenuState(null);
    const tab = tabs.find(t => t.id === tabId);
    if (!tab) return;
    const col = state.collections.find(c => c._id === tab.collectionId);
    const itemStillExists = col && tab.item.id
      ? findItemInTree(col.item, tab.item.id) !== null
      : false;
    const isLinked = !tab.fromHistory && col && itemStillExists;
    if (isLinked) {
      // Fast path: save without activating the tab
      document.dispatchEvent(
        new CustomEvent('apilix:request-tab-sync-save-existing', { detail: { tabIds: [tabId] } })
      );
    } else {
      // Orphaned or history tab — activate first, then let RequestBuilder handle the modal flow
      if (tabId !== activeTabId) {
        dispatch({ type: 'SET_ACTIVE_TAB', payload: tabId });
        dispatch({ type: 'SET_VIEW', payload: 'request' });
      }
      requestAnimationFrame(() =>
        document.dispatchEvent(new CustomEvent('apilix:save'))
      );
    }
  }

  function handleMenuSaveAs(tabId: string) {
    setMenuState(null);
    document.dispatchEvent(
      new CustomEvent('apilix:save-as', { detail: { tabId } })
    );
  }

  function handleMenuSaveAll() {
    setMenuState(null);
    document.dispatchEvent(new CustomEvent('apilix:save-all'));
  }

  // ── Rename helpers ────────────────────────────────────────────────────────

  function commitRenameForTab(tabId: string, newName: string) {
    const tab = tabs.find(t => t.id === tabId);
    if (!tab) { setRenamingTabId(null); return; }
    const collection = state.collections.find(c => c._id === tab.collectionId);
    const itemId = tab.item.id;
    if (collection && itemId) {
      dispatch({
        type: 'UPDATE_COLLECTION',
        payload: { ...collection, item: renameItemById(collection.item, itemId, newName) },
      });
    }
    dispatch({
      type: 'UPDATE_TAB_ITEM',
      payload: { tabId, item: { ...tab.item, name: newName } },
    });
    setRenamingTabId(null);
  }

  // ── Drag helpers ──────────────────────────────────────────────────────────

  function handleDragStart(e: React.DragEvent, tabId: string) {
    setDraggingId(tabId);
    e.dataTransfer.effectAllowed = 'move';
  }

  function handleDragOver(e: React.DragEvent, tabIndex: number) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const pos = e.clientX < rect.left + rect.width / 2 ? tabIndex : tabIndex + 1;
    if (pos !== insertBefore) setInsertBefore(pos);
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    if (draggingId === null || insertBefore === null) return;
    const fromIdx = tabs.findIndex(t => t.id === draggingId);
    if (fromIdx === -1) { setDraggingId(null); setInsertBefore(null); return; }
    const newTabs = [...tabs];
    const [removed] = newTabs.splice(fromIdx, 1);
    const adjustedIdx = insertBefore > fromIdx ? insertBefore - 1 : insertBefore;
    newTabs.splice(adjustedIdx, 0, removed);
    dispatch({ type: 'REORDER_TABS', payload: newTabs.map(t => t.id) });
    setDraggingId(null);
    setInsertBefore(null);
  }

  function handleDragEnd() {
    setDraggingId(null);
    setInsertBefore(null);
  }

  const menuTab = menuState ? tabs.find(t => t.id === menuState.tabId) ?? null : null;
  const menuTabIndex = menuState ? tabs.findIndex(t => t.id === menuState.tabId) : -1;
  const hasDirtyTabs = dirtyIds.size > 0;
  const hasCloseAllTarget = tabs.some(t => !dirtyIds.has(t.id));

  function isOrphanTab(tab: typeof menuTab) {
    if (!tab?.collectionId || !tab?.item.id) return true;
    const col = state.collections.find(c => c._id === tab.collectionId);
    if (!col) return true;
    // Item may have been deleted from the collection while the tab is still open
    return findItemInTree(col.item, tab.item.id) === null;
  }

  return (
    <div className="relative h-8 bg-slate-900 border-b border-slate-800 shrink-0">
      {/* Left scroll button — overlays the scroll container with a gradient fade */}
      {showScrollButtons && (
        <button
          onMouseDown={e => e.preventDefault()}
          onClick={handleScrollLeft}
          disabled={!canScrollLeft}
          className="tab-scroll-fade-left absolute left-0 top-0 bottom-0 z-10 w-7 flex items-center justify-center
            bg-gradient-to-r from-slate-900 via-slate-900/80 to-transparent
            text-slate-400 hover:text-orange-400 disabled:text-slate-700
            transition-colors duration-150"
          title="Scroll tabs left"
        >
          <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
          </svg>
        </button>
      )}

      {/* Scrollable tabs container */}
      <div
        ref={scrollContainerRef}
        className={`flex h-full overflow-x-auto scrollbar-none${showScrollButtons ? ' px-7' : ''}`}
        onScroll={updateScrollState}
        onDragLeave={e => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setInsertBefore(null);
        }}
      >
        {/* Not a request tab: it is left out of the saved tab session, the menus and the reordering. */}
        {whatsNew && (
          <div
            onMouseDown={e => { if (e.button === 1) { e.preventDefault(); dispatch({ type: 'CLOSE_WHATS_NEW' }); } }}
            className={`relative flex items-center gap-1.5 px-3 h-full select-none shrink-0 border-r border-slate-800 transition-colors ${
              whatsNew.active
                ? 'bg-slate-950 text-slate-100 after:absolute after:bottom-0 after:left-0 after:right-0 after:h-0.5 after:bg-orange-500'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
            }`}
          >
            <button className="h-full text-xs" onClick={() => dispatch({ type: 'ACTIVATE_WHATS_NEW' })}>What's new</button>
            <button
              onClick={() => dispatch({ type: 'CLOSE_WHATS_NEW' })}
              className="w-4 h-4 shrink-0 rounded flex items-center justify-center text-slate-500 hover:text-slate-200 hover:bg-slate-700 transition-colors"
              title="Close tab"
              aria-label="Close What's new"
            >
              <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        )}
        {tabs.map((tab, i) => (
          <div key={tab.id} data-tab-id={tab.id} className="relative flex items-stretch shrink-0">
            {draggingId && insertBefore === i && (
              <div className="w-0.5 bg-orange-500 self-stretch pointer-events-none shrink-0" />
            )}
            <Tab
              tab={tab}
              isActive={tab.id === shownTabId}
              isDirty={!tab.isPreview && dirtyIds.has(tab.id)}
              isDragging={tab.id === draggingId}
              isRenaming={renamingTabId === tab.id}
              onActivate={() => {
                if (tab.isPreview) dispatch({ type: 'PROMOTE_TAB', payload: tab.id });
                if (tab.id !== shownTabId) {
                  dispatch({ type: 'SET_ACTIVE_TAB', payload: tab.id });
                  dispatch({ type: 'SET_VIEW', payload: 'request' });
                }
              }}
              onPromote={() => dispatch({ type: 'PROMOTE_TAB', payload: tab.id })}
              onClose={e => {
                e.stopPropagation();
                if (!tab.isPreview && dirtyIds.has(tab.id)) {
                  setPendingCloseTabId(tab.id);
                  return;
                }
                dispatch({ type: 'CLOSE_TAB', payload: tab.id });
              }}
              onRename={newName => commitRenameForTab(tab.id, newName)}
              onStartRename={() => { setMenuState(null); setRenamingTabId(tab.id); }}
              onCancelRename={() => setRenamingTabId(null)}
              onOpenMenu={(e, usePointer) => openMenu(tab.id, e, usePointer)}
              onDragStart={e => handleDragStart(e, tab.id)}
              onDragOver={e => handleDragOver(e, i)}
              onDrop={handleDrop}
              onDragEnd={handleDragEnd}
            />
          </div>
        ))}
        {draggingId && insertBefore === tabs.length && (
          <div className="w-0.5 bg-orange-500 self-stretch pointer-events-none shrink-0" />
        )}
        <button
          onClick={() => dispatch({ type: 'OPEN_BLANK_TAB' })}
          className="flex items-center justify-center w-7 h-full shrink-0 text-slate-500 hover:text-slate-200 hover:bg-slate-800/60 transition-colors"
          title="New request"
        >
          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
          </svg>
        </button>
      </div>

      {/* Right scroll button — overlays the scroll container with a gradient fade */}
      {showScrollButtons && (
        <button
          onMouseDown={e => e.preventDefault()}
          onClick={handleScrollRight}
          disabled={!canScrollRight}
          className="tab-scroll-fade-right absolute right-0 top-0 bottom-0 z-10 w-7 flex items-center justify-center
            bg-gradient-to-l from-slate-900 via-slate-900/80 to-transparent
            text-slate-400 hover:text-orange-400 disabled:text-slate-700
            transition-colors duration-150"
          title="Scroll tabs right"
        >
          <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
          </svg>
        </button>
      )}

      {/* Context menu (portaled to body to avoid overflow clipping) */}
      {menuState && menuTab && (
        <TabContextMenu
          tabId={menuState.tabId}
          tabIndex={menuTabIndex}
          isDirty={dirtyIds.has(menuState.tabId)}
          isActive={menuState.tabId === activeTabId}
          totalTabs={tabs.length}
          pos={menuState.pos}
          onClose={() => setMenuState(null)}
          onSave={() => handleMenuSave(menuState.tabId)}
          onSaveAs={() => handleMenuSaveAs(menuState.tabId)}
          onSaveAll={handleMenuSaveAll}
          hasDirtyTabs={hasDirtyTabs}
          onRename={() => handleMenuRename(menuState.tabId)}
          onDuplicate={() => handleMenuDuplicate(menuState.tabId)}
          onCloseSaved={() => handleMenuCloseSaved(menuState.tabId)}
          onCloseAllToRight={() => handleMenuCloseAllToRight(menuState.tabId)}
          onCloseOthers={() => handleMenuCloseOthers(menuState.tabId)}
          onShowInTree={() => handleMenuShowInTree(menuState.tabId)}
          onCloseAll={handleMenuCloseAll}
          hasCloseAllTarget={hasCloseAllTarget}
          isOrphan={isOrphanTab(menuTab)}
        />
      )}

      {/* Unsaved-tab close confirmation modal */}
      {pendingCloseTabId && (() => {
        const tab = tabs.find(t => t.id === pendingCloseTabId);
        return (
          <ConfirmModal
            title="Unsaved changes"
            message={<><strong className="text-slate-200">{tab?.item.name ?? 'This tab'}</strong> has unsaved changes. Closing it will permanently discard them.</>}
            confirmLabel="Close anyway — discard changes"
            onConfirm={() => {
              dispatch({ type: 'CLOSE_TAB', payload: pendingCloseTabId });
              setPendingCloseTabId(null);
            }}
            onCancel={() => setPendingCloseTabId(null)}
          />
        );
      })()}
    </div>
  );
}
