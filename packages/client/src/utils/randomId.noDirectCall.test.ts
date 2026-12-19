import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
  });
}

describe('plain-http pages (a phone on the LAN)', () => {
  it('no client source calls crypto.randomUUID() directly: use randomUUID() from utils/randomId', () => {
    const offenders = sources(join(__dirname, '..'))
      .filter(f => !f.endsWith('randomId.ts'))
      .filter(f => /\bcrypto\.randomUUID\s*\(/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
