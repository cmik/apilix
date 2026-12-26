import { marked } from 'marked';
import DOMPurify from 'dompurify';

/**
 * Markdown to HTML for the description previews. The text comes from requests, so also from imported or synced
 * collections: it is untrusted. The HTML is sanitized: no scripts, event handlers, javascript: links, no forms or
 * inline styles (a fake form or a full-screen overlay is as harmful as a script), and links open outside the app.
 */

const FORBID_TAGS = ['form', 'input', 'button', 'textarea', 'select', 'option', 'style', 'link', 'meta', 'base', 'map', 'area'];
const FORBID_ATTR = ['style', 'action', 'formaction', 'srcset', 'usemap'];

let hooked = false;
function ensureHook() {
  if (hooked) return;
  hooked = true;
  // a link must never navigate the app window away from the editor
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.hasAttribute('href')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function renderMarkdown(text: string): string {
  // without a DOM the sanitizer cannot work (and would return its input): fail closed
  if (!DOMPurify.isSupported) return `<pre>${escapeHtml(text)}</pre>`;
  ensureHook();
  const html = marked.parse(text, { async: false }) as string;
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS, FORBID_ATTR, ADD_ATTR: ['target'] });
}

export const EMPTY_PREVIEW_HTML = '<p class="text-slate-600 italic">Nothing to preview.</p>';
