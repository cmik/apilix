import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfigEnv, Plugin, UserConfig } from 'vite';

// by a variable: the type check of src does not cover the build configuration
const file = '../vite.config';
const { default: config } = await import(/* @vite-ignore */ file);

const load = (command: ConfigEnv['command']) => (config as (env: ConfigEnv) => UserConfig)({ command, mode: 'test' });
const plugin = (c: UserConfig) => (c.plugins as Plugin[]).flat().find(p => p.name === 'apilix-dev-token')!;

describe('the access token in web mode', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is written in the page only, and never in a build', () => {
    vi.stubEnv('APILIX_ACCESS_TOKEN', 'secret-token');
    for (const command of ['serve', 'build'] as const) expect(JSON.stringify(load(command).define)).not.toContain('secret-token');
    const p = plugin(load('serve'));
    expect(p.apply).toBe('serve');
    expect(JSON.stringify((p.transformIndexHtml as () => unknown)())).toContain('secret-token');
    expect(load('serve').server?.cors).toBe(false);
  });

  it('adds nothing without a token', () => {
    vi.stubEnv('APILIX_ACCESS_TOKEN', '');
    expect((plugin(load('serve')).transformIndexHtml as () => unknown)()).toEqual([]);
  });
});
