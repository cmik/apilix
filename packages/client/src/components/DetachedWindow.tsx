import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * Renders its children in a window opened by the caller (window.open must happen in the click handler). The content
 * stays part of this React tree: it updates live and text stays text, no HTML is built by hand.
 */
export default function DetachedWindow({ win, title, theme, onClosed, children }: { win: Window; title: string; theme: string; onClosed: () => void; children: ReactNode }) {
  const [root, setRoot] = useState<HTMLElement | null>(null);

  useEffect(() => {
    const doc = win.document;
    doc.title = title;
    // same stylesheets as the main window (absolute addresses: the new document has none of its own)
    for (const node of Array.from(document.head.querySelectorAll('style, link[rel="stylesheet"]'))) {
      const copy = doc.importNode(node, true) as HTMLElement;
      if (node instanceof HTMLLinkElement) (copy as HTMLLinkElement).href = node.href;
      doc.head.appendChild(copy);
    }
    const el = doc.createElement('div');
    el.className = 'flex flex-col h-screen bg-slate-900 text-slate-200';
    doc.body.appendChild(el);
    setRoot(el);
    const watch = window.setInterval(() => { if (win.closed) onClosed(); }, 500);
    const close = () => win.close();
    window.addEventListener('beforeunload', close);
    return () => {
      window.clearInterval(watch);
      window.removeEventListener('beforeunload', close);
      el.remove();
    };
  }, [win, title, onClosed]);

  useEffect(() => {
    if (!root) return;
    const from = document.documentElement;
    for (const a of Array.from(from.attributes)) win.document.documentElement.setAttribute(a.name, a.value);
    win.document.documentElement.classList.toggle('light', theme === 'light');
  }, [root, theme, win]);

  return root ? createPortal(children, root) : null;
}
