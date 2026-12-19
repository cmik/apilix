import { useEffect, useRef } from 'react';

/**
 * A tab strip that scrolls sideways: bring the active tab into view when it changes (a request restored on a later tab
 * would otherwise sit off-screen). Mark the active button with data-active-tab="true"; attach the ref to the strip.
 */
export function useScrollActiveTab<T extends HTMLElement>(active: string) {
  const ref = useRef<T>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[data-active-tab="true"]')?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
  }, [active]);
  return ref;
}
