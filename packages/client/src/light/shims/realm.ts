/**
 * Stand-in for packages/core/src/sandbox/realm.js in the script Worker (light mode). A browser has no context to
 * create: the script runs in the Worker, with only the names of its API in scope (see ./vm.ts). The Worker is what
 * keeps it away from the page.
 */
import guest from '../../../../core/src/sandbox/generated/guest.js';
import xml from '../../../../core/src/sandbox/generated/xml.js';
import { Script, createContext } from './vm';

const LIBRARIES: Record<string, string> = { guest: guest as string, xml: xml as string };
const loaded = new Map<string, unknown>();

export function createRealm() {
  let scope: object = createContext({});
  return {
    library(name: string): unknown {
      if (!loaded.has(name)) {
        if (!LIBRARIES[name]) throw new Error(`${name} is not available in the web version`);
        loaded.set(name, new Function(`return ${LIBRARIES[name]};`)());
      }
      return loaded.get(name);
    },
    install(_guest: unknown, globals: object) { scope = createContext(globals); },
    compile: (code: string) => new Script(code),
    run: (script: Script) => script.runInContext(scope),
    drain() {}, // the browser runs them by itself; a script that never ends is stopped with its Worker
  };
}
export const isProxy = () => false;
export const bson = () => { throw new Error('MongoDB is not available in the web version'); };
export default { createRealm, isProxy, bson };
