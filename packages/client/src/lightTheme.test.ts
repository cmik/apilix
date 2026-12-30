import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) && !/\.test\./.test(e.name) ? [join(dir, e.name)] : []);

/** Classes with a rule of their own (`html.light .name`, with or without a state) that sets the background. */
function lightBackgrounds(css: string): Set<string> {
  const out = new Set<string>();
  for (const [, selectors, body] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/background(-color)?:/.test(body)) continue;
    for (const selector of selectors.split(',')) {
      const own = selector.trim().match(/^html\.light \.((?:\\.|[\w-])+)(?:::?[\w-]+)*$/);
      if (own) out.add(own[1].replace(/\\/g, ''));
    }
  }
  return out;
}

describe('light theme', () => {
  // The components are written for the dark theme: index.css gives each dark surface its light colour.
  it('has a light colour for every dark slate background', () => {
    const known = lightBackgrounds(readFileSync(join(__dirname, 'index.css'), 'utf8'));
    const missing = new Set<string>();
    for (const file of files(__dirname)) {
      for (const [name] of readFileSync(file, 'utf8').matchAll(/(?<![\w:/-])(?:[a-z-]+:)*bg-slate-(?:600|700|800|900|950)(?:\/\d+)?(?![\w/])/g)) {
        if (!known.has(name)) missing.add(name);
      }
    }
    expect([...missing]).toEqual([]);
  });
});
