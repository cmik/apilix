// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { renderMarkdown } from './markdown';

describe('renderMarkdown', () => {
  it('renders markdown', () => {
    expect(renderMarkdown('# Title\n\n**bold** and `code`')).toContain('<h1');
    expect(renderMarkdown('**bold**')).toContain('<strong>bold</strong>');
  });

  it('removes scripts, event handlers and javascript: links', () => {
    const html = renderMarkdown('<img src=x onerror="alert(1)"><script>alert(2)</script><a href="javascript:alert(3)">x</a>\n\n[y](javascript:alert(4)) <iframe src="//evil"></iframe> <svg onload=alert(5)></svg>');
    expect(html).not.toMatch(/onerror|onload|<script|javascript:|<iframe/i);
    expect(html).toContain('<img');
  });

  it('keeps ordinary links and images', () => {
    const html = renderMarkdown('[docs](https://example.com/a) ![pic](https://example.com/p.png)');
    expect(html).toContain('href="https://example.com/a"');
    expect(html).toContain('src="https://example.com/p.png"');
  });
});
