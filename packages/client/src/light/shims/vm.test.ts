import { describe, expect, it } from 'vitest';
import { createContext, Script, runInContext } from './vm';

const wrap = (body: string) => `(async function(){\n'use strict';\n${body}\n})();`;
const run = (body: string, sandbox: object = {}) => new Script(wrap(body)).runInContext(createContext(sandbox)) as Promise<unknown>;

describe('vm shim for the script Worker', () => {
  it('runs an async script and hands its promise back', async () => {
    const out: unknown[] = [];
    await run('out.push(await Promise.resolve(41 + 1));', { out });
    expect(out).toEqual([42]);
  });

  it('a name that is not in the context is undefined, host globals included', async () => {
    const out: Record<string, unknown> = {};
    await run('out.a = typeof fetch; out.b = typeof self; out.c = typeof postMessage; out.d = typeof importScripts; out.e = typeof document;', { out });
    expect(out).toEqual({ a: 'undefined', b: 'undefined', c: 'undefined', d: 'undefined', e: 'undefined' });
  });

  it('the names the context gives are there, and so are the language built-ins', async () => {
    const out: Record<string, unknown> = {};
    await run('out.x = apx.v; out.m = new Map([[1, 2]]).get(1); out.s = typeof Symbol(); out.big = typeof 1n; out.g = typeof globalThis;', { out, apx: { v: 7 } });
    expect(out).toEqual({ x: 7, m: 2, s: 'symbol', big: 'bigint', g: 'object' });
  });

  it('every ordinary name of the language is there without being given', async () => {
    const out: Record<string, unknown> = {};
    await run(`out.missing = [['Error', typeof Error], ['Object', typeof Object], ['Array', typeof Array], ['String', typeof String], ['Number', typeof Number],
      ['Boolean', typeof Boolean], ['Date', typeof Date], ['RegExp', typeof RegExp], ['Math', typeof Math], ['JSON', typeof JSON], ['Uint8Array', typeof Uint8Array],
      ['ArrayBuffer', typeof ArrayBuffer], ['parseInt', typeof parseInt], ['parseFloat', typeof parseFloat], ['isNaN', typeof isNaN],
      ['encodeURIComponent', typeof encodeURIComponent], ['escape', typeof escape]].filter(([, t]) => t === 'undefined').map(([n]) => n);`, { out });
    expect(out.missing).toEqual([]);
  });

  it('globalThis is the context, not the Worker', async () => {
    const out: Record<string, unknown> = {};
    await run('out.f = typeof globalThis.fetch; out.v = globalThis.apx.v;', { out, apx: { v: 1 } });
    expect(out).toEqual({ f: 'undefined', v: 1 });
  });

  it('an unknown name is a ReferenceError, to read and to assign, like in a Node vm context', async () => {
    await expect(run('const x = typo + 1;', { Error })).rejects.toThrow(/typo is not defined/);
    await expect(run('tokn = 5;', { Error })).rejects.toThrow(/tokn is not defined/);
    const out: Record<string, unknown> = {};
    await run('out.t = typeof typo;', { out });
    expect(out.t).toBe('undefined');
  });

  it('an error of the script rejects its promise', async () => {
    await expect(run("throw new Error('boom');", { Error })).rejects.toThrow('boom');
  });

  it('runInContext with empty code does nothing', () => {
    expect(runInContext('', createContext({}))).toBeUndefined();
  });
});
