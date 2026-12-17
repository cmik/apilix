'use strict';

// simple-git is optional and large, so it is loaded on first use. Version 4 exports the factory as `simpleGit`
// (older versions export the function itself): return the factory in both cases, or null when it is not installed.
let factory;
let tried = false;

function loadSimpleGit() {
  if (!tried) {
    tried = true;
    try {
      const mod = require('simple-git');
      factory = typeof mod === 'function' ? mod : (mod.simpleGit || mod.default || null);
    } catch { factory = null; }
  }
  return factory || null;
}

module.exports = { loadSimpleGit };
