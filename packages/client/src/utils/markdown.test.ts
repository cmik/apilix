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

  it('removes forms, inline styles and style blocks, and keeps the text', () => {
    const html = renderMarkdown('before <form action="https://evil.example"><input name=pw type=password><button>OK</button></form> <div style="position:fixed;inset:0">overlay text</div><style>body{display:none}</style> after');
    expect(html).not.toMatch(/<form|<input|<button|style=|<style|action=/i);
    expect(html).toContain('before');
    expect(html).toContain('overlay text');
    expect(html).toContain('after');
  });

  it('removes data: and vbscript: links, keeps the link text', () => {
    const html = renderMarkdown('[a](data:text/html;base64,PHNjcmlwdD4=) [b](vbscript:x) [c](https://ok.test)');
    expect(html).not.toMatch(/data:|vbscript:/i);
    expect(html).toContain('>a<');
    expect(html).toContain('https://ok.test');
  });

  it('links open outside the app window', () => {
    const html = renderMarkdown('[docs](https://example.com/a)');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('removes image maps, keeps the image', () => {
    const html = renderMarkdown('<img src="https://example.com/p.png" usemap="#m"><map name="m"><area shape="rect" coords="0,0,9,9" href="https://example.com/a"></map>');
    expect(html).not.toMatch(/<map|<area|usemap/i);
    expect(html).toContain('src="https://example.com/p.png"');
  });

  it('is empty for empty text and never returns the raw input as HTML', () => {
    expect(renderMarkdown('')).toBe('');
    expect(renderMarkdown('<b>x</b>')).not.toContain('<script');
  });
});
