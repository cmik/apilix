import { marked } from 'marked';
import DOMPurify from 'dompurify';

/**
 * Markdown to HTML for the description previews. The text comes from requests, so also from imported or synced
 * collections: it is untrusted, and the HTML is sanitized (no scripts, no event handlers, no javascript: links).
 */
export function renderMarkdown(text: string): string {
  const html = marked.parse(text, { async: false }) as string;
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
}

export const EMPTY_PREVIEW_HTML = '<p class="text-slate-600 italic">Nothing to preview.</p>';
