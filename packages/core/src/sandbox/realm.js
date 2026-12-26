'use strict';
/**
 * Where a script runs: a V8 context of its own, new for each script. The web version replaces this file (a browser
 * has no `vm`; there, a Worker keeps the script away from the page).
 */
const vm = require('vm');
const { types } = require('util');

const LIBRARIES = {
  guest: () => require('./generated/guest'),
  xml: () => require('./generated/xml'),
  bson: () => require('./generated/bson'),
};
const compiled = new Map();

function library(name) {
  let script = compiled.get(name);
  if (!script) {
    script = new vm.Script(LIBRARIES[name](), { filename: `apilix-${name}.js` });
    compiled.set(name, script);
  }
  return script;
}

// `import` where it could load a module. V8 then reads the code with `enum` in the same places: that reserved word is
// valid as the name of a property or a method, and inside a text, a comment or a regular expression, never as an
// instruction. If the code no longer compiles, it was one.
const MODULE_LOADING = /(?<![\w$])import(?=\s*(?:\(|\/[/*]|<!--|-->|\.\s*(?:source|defer|\/[/*]|<!--|-->)))/g;

/** Compiles the code of a script, or throws an error with what is wrong. */
function compile(code) {
  const script = new vm.Script(code, { filename: 'apilix-script.js' });
  const marked = code.replace(MODULE_LOADING, 'enum');
  if (marked !== code) {
    try { new vm.Script(marked); } catch (_) { throw new SyntaxError('import() is not available in scripts'); } // eslint-disable-line no-new
  }
  return script;
}

const NOTHING = new vm.Script('');

function createRealm() {
  // 'afterEvaluate': what promises have to do runs at the end of run() and drain(), within their time limit
  const context = vm.createContext(vm.constants.DONT_CONTEXTIFY, {
    name: 'apilix-script', codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate',
  });
  return {
    library: (name) => library(name).runInContext(context),
    install: (guest, globals) => guest.install(globals),
    compile,
    run: (script, timeout) => script.runInContext(context, timeout ? { timeout } : undefined),
    /**
     * Lets the promises of the script go on, for `timeout` ms at most. Known limit: when something in the process has
     * turned on async_hooks (a debugging tool, node:test), Node does not survive a script stopped here. Nothing in
     * the app does.
     */
    drain: (timeout) => { NOTHING.runInContext(context, { timeout }); },
  };
}

module.exports = { createRealm, isProxy: types.isProxy, bson: () => require('mongodb').BSON };
