'use strict';
/**
 * Where a script runs: a V8 context of its own, new for each script. The web version replaces this file (a browser
 * has no `vm`; there, a Worker keeps the script away from the page).
 */
const vm = require('vm');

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

// `import` where it could load a module. The same place is then read by V8 with a word that is only valid inside a
// text, a comment or a regular expression: if the code no longer compiles, it was an instruction.
const MODULE_LOADING = /(?<![\w$])import(?=\s*(?:\(|\/[/*]|<!--|-->|\.\s*(?:source|defer|\/[/*]|<!--|-->)))/g;
const NOT_A_WORD = '1mport';

/** Compiles the code of a script, or throws an error with what is wrong. */
function compile(code) {
  const script = new vm.Script(code, { filename: 'apilix-script.js' });
  const marked = code.replace(MODULE_LOADING, NOT_A_WORD);
  if (marked !== code) {
    try { new vm.Script(marked); } catch (_) { throw new SyntaxError('import() is not available in scripts'); } // eslint-disable-line no-new
  }
  return script;
}

function createRealm() {
  const context = vm.createContext(vm.constants.DONT_CONTEXTIFY, { name: 'apilix-script', codeGeneration: { strings: false, wasm: false } });
  return {
    library: (name) => library(name).runInContext(context),
    install: (guest, globals) => guest.install(globals),
    compile,
    run: (script, timeout) => script.runInContext(context, timeout ? { timeout } : undefined),
  };
}

module.exports = { createRealm };
