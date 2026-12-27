/**
 * Stand-in for Node's `vm` inside the script Worker (light mode). A "context" is the object of globals the script
 * sees; code runs through `with` over a Proxy that claims every name, so a name that is not in the context reads as
 * undefined instead of reaching the Worker's own globals (fetch, importScripts, postMessage, self...).
 *
 * This keeps accidents out. It is NOT a security boundary (a determined script can climb to the real globals
 * through constructors): the Worker itself (no DOM, no page storage, killed on a timeout) is what contains it.
 */
const CONTEXT = Symbol('apilix.vm.context');

// What every Node `vm` context has of its own (the ECMAScript built-ins); nothing of the Worker's host globals
const BUILTINS = new Set([
  'undefined', 'NaN', 'Infinity', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'Symbol', 'Proxy', 'Reflect', 'BigInt',
  'Intl', 'Function', 'eval', 'DataView', 'BigInt64Array', 'BigUint64Array', 'AggregateError', 'EvalError', 'RangeError',
  'ReferenceError', 'SyntaxError', 'TypeError', 'URIError', 'Error',
  'Object', 'Array', 'String', 'Number', 'Boolean', 'Date', 'RegExp', 'Math', 'JSON', 'ArrayBuffer',
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'escape', 'unescape',
]);

export function createContext<T extends object>(sandbox: T): T {
  Object.defineProperty(sandbox, CONTEXT, { value: true, enumerable: false });
  return sandbox;
}

export class Script {
  private readonly fn: (scope: object) => unknown;
  constructor(code: string, _options?: { filename?: string }) {
    // sloppy-mode wrapper (needed by `with`); the user code carries its own 'use strict'
    // script-runtime hands over one expression statement (an async IIFE): return its value, the promise
    this.fn = new Function('__scope', `with (__scope) {\nreturn ${code.trim().replace(/;$/, '')}\n}`) as (scope: object) => unknown;
  }
  runInContext(context: object, _options?: { timeout?: number }): unknown {
    const guard: object = new Proxy(context as Record<PropertyKey, unknown>, {
      // Names of the context and the built-ins are the script's; the Worker's own globals (fetch, self, postMessage...)
      // are claimed too, and read as undefined, so a script cannot reach them by name. Any other name is unknown:
      // reading it throws ReferenceError and so does assigning it in strict mode, as in a Node vm context.
      has: (t, key) => key !== Symbol.unscopables && (key in t || (typeof key === 'string' && (BUILTINS.has(key) || key in globalThis))),
      get: (t, key) => {
        if (key === Symbol.unscopables) return undefined;
        if (key === 'globalThis') return guard;
        if (key in t) return (t as Record<PropertyKey, unknown>)[key];
        return typeof key === 'string' && BUILTINS.has(key) ? (globalThis as Record<string, unknown>)[key] : undefined;
      },
    });
    return this.fn(guard);
  }
}

/** Runs `code` in the context and returns its value (script-runtime calls it with '' to let pending microtasks settle). */
export function runInContext(code: string, context: object, options?: { timeout?: number }): unknown {
  return new Script(code).runInContext(context, options);
}

export default { createContext, Script, runInContext };
