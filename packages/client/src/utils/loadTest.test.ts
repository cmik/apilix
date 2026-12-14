import { describe, it, expect } from 'vitest';
import {
  DEFAULT_LOAD_FORM, buildLoad, parseDurationMs, parseSteps, exceedsDefaults, chartGeometry, appendSeries, niceMax,
  listLoadTargets, itemsForTarget, stopReasonText, formatBytes,
} from './loadTest';
import type { LoadSeriesPoint } from './loadTest';

const pt = (t: number, over: Partial<LoadSeriesPoint> = {}): LoadSeriesPoint => ({ t, users: 1, requests: 10, errors: 0, avgMs: 20, p95Ms: 40, maxMs: 80, ...over });

describe('parseDurationMs', () => {
  it('reads seconds, ms, minutes and hours', () => {
    expect(parseDurationMs('30')).toBe(30000);
    expect(parseDurationMs('30s')).toBe(30000);
    expect(parseDurationMs('1500ms')).toBe(1500);
    expect(parseDurationMs(' 2m ')).toBe(120000);
    expect(parseDurationMs('1h')).toBe(3600000);
    expect(parseDurationMs('1.5s')).toBe(1500);
  });
  it('refuses the rest', () => {
    for (const bad of ['', 'abc', '0', '-5s', '1x', 's', '1 2s']) expect(parseDurationMs(bad), bad).toBeNull();
  });
});

describe('parseSteps', () => {
  it('reads users:duration pairs', () => {
    const steps = parseSteps('10:20s, 0:5s,50:1m');
    expect(steps).toHaveLength(3);
    expect(steps).toMatchObject([{ users: 10, durationMs: 20000 }, { users: 0, durationMs: 5000 }, { users: 50, durationMs: 60000 }]);
  });
  it('says what is wrong', () => {
    for (const bad of ['', ',', '10', ':20s', '10:', 'a:20s', '10:abc', '1001:5s']) expect(typeof parseSteps(bad), bad).toBe('string');
    expect(typeof parseSteps(Array(51).fill('1:1s').join(','))).toBe('string');
  });
});

describe('buildLoad', () => {
  it('builds a constant profile with the defaults of the form', () => {
    const b = buildLoad(DEFAULT_LOAD_FORM);
    expect(b.error).toBeUndefined();
    expect(b.profile).toEqual({ type: 'constant', users: 10, duration: '30s' });
    expect(b.maxUsers).toBe(10);
    expect(b.durationMs).toBe(30000);
    expect(b.thresholds).toBeUndefined();
    expect(b.abortErrorRatePct).toBe(50);
  });
  it('builds a ramp and steps', () => {
    expect(buildLoad({ ...DEFAULT_LOAD_FORM, type: 'ramp', users: '40', ramp: '20s', duration: '1m' }).profile).toEqual({ type: 'ramp', users: 40, duration: '1m', ramp: '20s' });
    const steps = buildLoad({ ...DEFAULT_LOAD_FORM, type: 'steps', steps: '5:10s,20:20s' });
    expect(steps.profile).toEqual({ type: 'steps', steps: [{ users: '5', duration: '10s' }, { users: '20', duration: '20s' }] });
    expect([steps.maxUsers, steps.durationMs]).toEqual([20, 30000]);
  });
  it('carries thresholds, think time and the breaker', () => {
    const b = buildLoad({ ...DEFAULT_LOAD_FORM, p95: '400', max: '2000', errorRate: '1.5', delay: '100', abortRate: '0' });
    expect(b.thresholds).toEqual({ p95Ms: 400, maxMs: 2000, maxErrorRatePct: 1.5 });
    expect(b.delay).toBe(100);
    expect(b.abortErrorRatePct).toBe(0);
  });
  it('names the first problem', () => {
    const err = (over: Partial<typeof DEFAULT_LOAD_FORM>) => buildLoad({ ...DEFAULT_LOAD_FORM, ...over }).error;
    expect(err({ users: '0' })).toMatch(/Users/);
    expect(err({ users: '1001' })).toMatch(/Users/);
    expect(err({ users: '2.5' })).toMatch(/Users/);
    expect(err({ duration: 'soon' })).toMatch(/duration/);
    expect(err({ duration: '2h' })).toMatch(/1 hour/);
    expect(err({ type: 'ramp', ramp: '5m' })).toMatch(/ramp cannot be longer/);
    expect(err({ type: 'ramp', ramp: 'x' })).toMatch(/ramp/);
    expect(err({ type: 'steps', steps: '0:5s' })).toMatch(/needs a user/);
    expect(err({ type: 'steps', steps: '1:1h,1:1h' })).toMatch(/1 hour/);
    expect(err({ p95: 'x' })).toMatch(/p95/);
    expect(err({ max: '0' })).toMatch(/max/);
    expect(err({ errorRate: '101' })).toMatch(/error-rate/);
    expect(err({ delay: '6000' })).toMatch(/think time/);
    expect(err({ abortRate: '-1' })).toMatch(/circuit breaker/);
  });
  it('knows when a confirmation will be asked', () => {
    expect(exceedsDefaults(50, 60000)).toBe(false);
    expect(exceedsDefaults(51, 1000)).toBe(true);
    expect(exceedsDefaults(1, 60001)).toBe(true);
  });
});

describe('charts', () => {
  it('niceMax rounds up to 1, 2, 5, 10', () => {
    expect([niceMax(0), niceMax(0.3), niceMax(7), niceMax(120), niceMax(480), niceMax(520)]).toEqual([1, 0.5, 10, 200, 500, 1000]);
  });
  it('draws nothing under two points, then a path per line', () => {
    const lines = [{ key: 'p95Ms' as const, label: 'p95', color: 'accent' }, { key: 'maxMs' as const, label: 'max', color: 'warn' }];
    expect(chartGeometry([pt(0)], lines)).toBeNull();
    const g = chartGeometry([pt(0), pt(1, { maxMs: 200 }), pt(2)], lines)!;
    expect(g.yMax).toBe(200);
    expect(g.lastT).toBe(2);
    expect(g.lines).toHaveLength(2);
    expect(g.lines[0].d.startsWith('M44 ')).toBe(true);
    expect(g.lines[0].d.match(/L/g)).toHaveLength(2);
    expect(g.ticks.map(t => t.label)).toEqual(['0', '100', '200']);
  });
  it('leaves the partly elapsed last second out', () => {
    const lines = [{ key: 'requests' as const, label: 'r', color: 'ok' }];
    expect(chartGeometry([pt(0), pt(1, { partial: true })], lines)).toBeNull();
    const g = chartGeometry([pt(0), pt(1), pt(2, { requests: 1, partial: true })], lines)!;
    expect(g.lastT).toBe(1);
    expect(g.yMax).toBe(10);
  });
  it('keeps a spike when a long series is thinned out', () => {
    const long = Array.from({ length: 3000 }, (_, i) => pt(i, { maxMs: i === 1500 ? 900 : 10 }));
    const g = chartGeometry(long, [{ key: 'maxMs', label: 'max', color: 'warn' }])!;
    expect(g.yMax).toBe(1000);
    expect(g.lines[0].d.match(/[ML]/g)!.length).toBeLessThanOrEqual(600);
  });
  it('appendSeries adds a second, replaces the same one, ignores an older one', () => {
    let s: LoadSeriesPoint[] = [];
    s = appendSeries(s, pt(0));
    s = appendSeries(s, pt(1));
    s = appendSeries(s, pt(1, { requests: 99 }));
    s = appendSeries(s, pt(0, { requests: 5 }));
    s = appendSeries(s, null);
    expect(s.map(p => [p.t, p.requests])).toEqual([[0, 10], [1, 99]]);
  });
});

describe('targets and text', () => {
  const items = [
    { id: 'f', name: 'Users', item: [{ id: 'a', name: 'List', request: {} }, { id: 'g', name: 'Admin', item: [{ id: 'b', name: 'Ban', request: {} }] }] },
    { id: 'c', name: 'Health', request: {} },
    { name: 'no id', request: {} },
  ];
  it('lists folders and requests with their path', () => {
    expect(listLoadTargets(items)).toEqual([
      { id: 'f', label: 'Users', kind: 'folder' }, { id: 'a', label: 'Users / List', kind: 'request' },
      { id: 'g', label: 'Users / Admin', kind: 'folder' }, { id: 'b', label: 'Users / Admin / Ban', kind: 'request' },
      { id: 'c', label: 'Health', kind: 'request' },
    ]);
  });
  it('gives back the items of a target', () => {
    expect(itemsForTarget(items, '')).toBe(items);
    expect(itemsForTarget(items, 'g')!.map(i => i.id)).toEqual(['b']);
    expect(itemsForTarget(items, 'c')!.map(i => i.id)).toEqual(['c']);
    expect(itemsForTarget(items, 'b')!.map(i => i.id)).toEqual(['b']);
    expect(itemsForTarget(items, 'gone')).toBeNull();
  });
  it('texts', () => {
    expect(stopReasonText('completed')).toBe('');
    expect(stopReasonText('circuit-breaker')).toMatch(/circuit breaker/);
    expect(formatBytes(10)).toBe('10 B');
    expect(formatBytes(2048)).toBe('2 KB');
    expect(formatBytes(5 * 1048576)).toBe('5 MB');
  });
});
