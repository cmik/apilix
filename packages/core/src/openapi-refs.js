'use strict';

// Local `$ref` resolution shared by the OpenAPI modules. The specification is untrusted: only `#/...` pointers inside the
// document are followed (never a URL or a file), a loop of references gives undefined, and no regular expression is used.

const MAX_REF_HOPS = 20;

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Follow a local `$ref` ("#/components/schemas/Pet"). Returns undefined for an external or broken reference. */
function followRef(spec, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  let node = spec;
  for (const raw of ref.slice(2).split('/')) {
    // JSON pointer escapes; ~1 first would turn "~01" into "/"
    const key = raw.split('~1').join('/').split('~0').join('~');
    if (!isObject(node) && !Array.isArray(node)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(node, key)) return undefined; // not __proto__, constructor...
    node = node[key];
  }
  return node;
}

/** The object behind a node, following `$ref` up to a few hops (a loop of references gives undefined). */
function resolve(spec, node) {
  let cur = node;
  for (let hops = 0; hops < MAX_REF_HOPS; hops++) {
    if (!isObject(cur)) return undefined;
    if (typeof cur.$ref !== 'string') return cur;
    cur = followRef(spec, cur.$ref);
  }
  return undefined;
}

module.exports = { followRef, resolve, MAX_REF_HOPS };
