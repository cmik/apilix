import { useEffect, useRef } from 'react';

interface Props {
  tabs: readonly string[];
  active: string;
  onSelect: (tab: string) => void;
  /** Tabs that show the red "syntax error" dot. */
  errors?: ReadonlySet<string>;
}

/**
 * The Params / Auth / Headers / Body... tabs of the request builder. In a narrow pane (a vertical split, a small
 * window) the tabs do not shrink or disappear: the bar scrolls sideways, and the active tab is kept in view.
 */
export default function RequestTabsBar({ tabs, active, onSelect, errors }: Props) {
  const activeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    // jsdom has no scrollIntoView; `inline: 'nearest'` scrolls the bar only as far as needed
    activeRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [active]);

  return (
    <div role="tablist" aria-label="Request sections" className="flex overflow-x-auto scrollbar-thin border-b border-slate-700 bg-slate-800 shrink-0">
      {tabs.map(t => (
        <button
          key={t}
          ref={t === active ? activeRef : undefined}
          type="button"
          role="tab"
          aria-selected={t === active}
          onClick={() => onSelect(t)}
          className={`relative shrink-0 whitespace-nowrap px-4 py-2 text-xs font-medium transition-colors ${
            t === active
              ? 'text-orange-400 border-b-2 border-orange-400 -mb-px'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          {t}
          {errors?.has(t) && (
            <span className="absolute top-1.5 right-1 w-1.5 h-1.5 rounded-full bg-red-500" title="Syntax error in script" />
          )}
        </button>
      ))}
    </div>
  );
}
