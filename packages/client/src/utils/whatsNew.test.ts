import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RELEASES, releasesSince, releasesToShow, whatsNewAtStart, type WhatsNewRelease } from './whatsNew';
import { compareSemver } from './versionUtils';

const root = resolve(__dirname, '../../../..');
const item = { title: 't', text: 'x', wiki: 'Home' };
const list: WhatsNewRelease[] = [
  { version: '1.0.0-beta.41', items: [item] },
  { version: '1.0.0-beta.40', items: [] },
  { version: '1.0.0-beta.39', items: [item] },
  { version: '1.0.0-beta.38', items: [item] },
];
const versions = (r: WhatsNewRelease[]) => r.map(x => x.version.split('.').pop());

describe('content', () => {
  it('has an entry for the version of package.json (add one, `items: []` when there is nothing to show)', () => {
    const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    expect(RELEASES.map(r => r.version)).toContain(version);
  });

  it('is sorted, newest first', () => {
    for (let i = 1; i < RELEASES.length; i += 1) expect(compareSemver(RELEASES[i - 1].version, RELEASES[i].version)).toBeGreaterThan(0);
  });

  it.each(RELEASES.flatMap(r => r.items.map(i => i.wiki)))('%s is a page and a heading of the wiki', link => {
    const [page, anchor] = link.split('#');
    const file = resolve(root, 'wiki', `${page}.md`);
    expect(existsSync(file)).toBe(true);
    if (!anchor) return;
    const headings = readFileSync(file, 'utf8').split(/\r?\n/).filter(l => /^#{1,6} /.test(l))
      .map(l => l.replace(/^#+ /, '').trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-'));
    expect(headings).toContain(anchor);
  });
});

describe('whatsNewAtStart', () => {
  const start = (saved: { lastSeenVersion?: string } | null, current: string) => whatsNewAtStart(saved, current, list);

  it('stays closed on a first install and records the version', () => {
    expect(start(null, '1.0.0-beta.41')).toEqual({ lastSeenVersion: '1.0.0-beta.41', showSince: null });
  });

  it('opens after an update, also when no version was recorded yet', () => {
    expect(start({ lastSeenVersion: '1.0.0-beta.39' }, '1.0.0-beta.41')).toEqual({ lastSeenVersion: '1.0.0-beta.41', showSince: '1.0.0-beta.39' });
    expect(start({}, '1.0.0-beta.39')).toEqual({ lastSeenVersion: '1.0.0-beta.39', showSince: '1.0.0-beta.38' });
  });

  it('stays closed for the same version, or one with nothing to show', () => {
    expect(start({ lastSeenVersion: '1.0.0-beta.41' }, '1.0.0-beta.41').showSince).toBeNull();
    expect(start({}, '1.0.0-beta.38').showSince).toBeNull();
    expect(start({ lastSeenVersion: '1.0.0-beta.39' }, '1.0.0-beta.40')).toEqual({ lastSeenVersion: '1.0.0-beta.40', showSince: null });
  });

  it('going back to an older version keeps the newest one seen', () => {
    expect(start({ lastSeenVersion: '1.0.0-beta.41' }, '1.0.0-beta.39')).toEqual({ lastSeenVersion: '1.0.0-beta.41', showSince: null });
  });
});

describe('which releases', () => {
  it('lists every version that was skipped, never a future one', () => {
    expect(versions(releasesSince('1.0.0-beta.38', '1.0.0-beta.41', list))).toEqual(['41', '39']);
    expect(versions(releasesSince('1.0.0-beta.38', '1.0.0-beta.40', list))).toEqual(['39']);
  });

  it('opened by hand: the latest one with something to show', () => {
    expect(versions(releasesToShow(null, '1.0.0-beta.40', list))).toEqual(['39']);
  });
});
