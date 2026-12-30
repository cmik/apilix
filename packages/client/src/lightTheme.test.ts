import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? files(join(dir, e.name)) : /\.tsx$/.test(e.name) && !/\.test\./.test(e.name) ? [join(dir, e.name)] : []);

describe('light theme', () => {
  // The components are written for the dark theme: index.css gives each dark surface its light colour.
  it('has a light colour for every dark slate background', () => {
    const css = readFileSync(join(__dirname, 'index.css'), 'utf8');
    const known = new Set([...css.matchAll(/html\.light \.((?:\\.|[\w-])+)/g)].map(m => m[1].replace(/\\/g, '')));
    const missing = new Set<string>();
    for (const file of files(__dirname)) {
      for (const [name] of readFileSync(file, 'utf8').matchAll(/(?<![\w:/-])(?:hover:|focus:|disabled:)?bg-slate-(?:700|800|900|950)(?:\/\d+)?(?![\w/])/g)) {
        if (!known.has(name)) missing.add(name);
      }
    }
    expect([...missing]).toEqual([]);
  });
});
