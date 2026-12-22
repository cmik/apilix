#!/usr/bin/env node
'use strict';

/**
 * Copy the pages of wiki/ into a clone of the GitHub wiki, adjusting links that only work inside the repository.
 * The repository is the source: a page edited in the web wiki is overwritten. Pages that exist only in the web wiki
 * are left alone.
 *
 * Usage: node scripts/sync-wiki.js <wiki folder> <wiki clone> <git ref> <owner/repo>
 */

const fs = require('node:fs');
const path = require('node:path');

const [source, target, ref, repository] = process.argv.slice(2);
if (!source || !target || !ref || !repository) {
  console.error('Usage: node scripts/sync-wiki.js <wiki folder> <wiki clone> <git ref> <owner/repo>');
  process.exit(2);
}

const adjustLinks = (text) => text
  // files of the repository (../docs/..., ../packages/...): point at the released version; ../blob/ already works
  .replace(/\]\(\.\.\/(?!blob\/)([^)]+)\)/g, `](https://github.com/${repository}/blob/${ref}/$1)`)
  // another wiki page: the GitHub wiki wants no ".md"
  .replace(/\]\(([A-Z][A-Za-z0-9-]*)\.md(#[^)]*)?\)/g, (_, page, anchor = '') => `](${page}${anchor})`);

const pages = fs.readdirSync(source).filter((name) => name.endsWith('.md'));
if (!pages.length) {
  console.error(`No page found in ${source}`);
  process.exit(1);
}
for (const name of pages) {
  fs.writeFileSync(path.join(target, name), adjustLinks(fs.readFileSync(path.join(source, name), 'utf8')));
}
// screenshots: wiki/images/* is copied as is (the pages link to them as images/<name>)
const imagesSource = path.join(source, 'images');
let images = 0;
if (fs.existsSync(imagesSource)) {
  const imagesTarget = path.join(target, 'images');
  fs.mkdirSync(imagesTarget, { recursive: true });
  const wanted = (name) => /^[\w.-]+\.(png|jpe?g|gif|svg|webp)$/i.test(name);
  const present = fs.readdirSync(imagesSource);
  // the repository owns the images: one that was removed or renamed there goes from the wiki too
  for (const name of fs.readdirSync(imagesTarget)) {
    if (wanted(name) && !present.includes(name)) fs.rmSync(path.join(imagesTarget, name));
  }
  for (const name of present) {
    if (!wanted(name)) { console.warn(`Image skipped (use letters, digits, "-", "_" and "." in the name): ${name}`); continue; }
    fs.copyFileSync(path.join(imagesSource, name), path.join(target, 'images', name));
    images += 1;
  }
}
console.log(`${pages.length} wiki pages and ${images} images copied for ${ref}`);
