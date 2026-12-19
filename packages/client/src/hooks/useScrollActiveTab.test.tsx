// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { useScrollActiveTab } from './useScrollActiveTab';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function Strip({ active }: { active: string }) {
  const ref = useScrollActiveTab<HTMLDivElement>(active);
  return (
    <div ref={ref}>
      {['a', 'b', 'c'].map(k => <button key={k} data-testid={k} data-active-tab={active === k}>{k}</button>)}
    </div>
  );
}

describe('useScrollActiveTab', () => {
  it('scrolls the active tab into view, and again when it changes', () => {
    const calls: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) { calls.push((this as HTMLElement).dataset.testid ?? ''); };
    const { rerender } = render(<Strip active="a" />);
    rerender(<Strip active="c" />);
    expect(calls).toEqual(['a', 'c']);
  });

  it('does nothing where scrollIntoView does not exist', () => {
    // @ts-expect-error jsdom lacks it by default
    delete Element.prototype.scrollIntoView;
    expect(() => render(<Strip active="b" />)).not.toThrow();
  });
});
