#!/usr/bin/env node
'use strict';

// node scripts/check-release-files.js <folder> [tag]
// Stops a release whose files are not exactly those expected for the version of package.json (and for the tag).
const fs = require('node:fs');
const path = require('node:path');

const MIN_BYTES = 10 * 1024 * 1024; // the smallest one is about 90 MB

const expectedFiles = (version) => [
  `Apilix-${version}-arm64.dmg`,
  `Apilix-${version}.dmg`,
  `Apilix Setup ${version}.exe`,
  'apilix-linux',
  'apilix-macos',
  'apilix-win.exe',
];

/** @returns {string[]} what is wrong, empty when the release can go out */
function releaseProblems(folder, version, tag) {
  const problems = [];
  if (tag && tag !== `v${version}`) problems.push(`the tag ${tag} is not the version of package.json (v${version})`);
  const found = new Map(fs.readdirSync(folder, { withFileTypes: true }).map((e) => [e.name, e.isFile() ? fs.statSync(path.join(folder, e.name)).size : 0]));
  for (const name of expectedFiles(version)) {
    if (!found.has(name)) problems.push(`missing: ${name}`);
    else if (found.get(name) < MIN_BYTES) problems.push(`too small to be right: ${name} (${found.get(name)} bytes)`);
    found.delete(name);
  }
  for (const name of found.keys()) problems.push(`not expected: ${name}`);
  return problems;
}

module.exports = { expectedFiles, releaseProblems };

if (require.main === module) {
  const [folder, tag] = process.argv.slice(2);
  const { version } = require('../package.json');
  const problems = releaseProblems(folder, version, tag);
  if (problems.length) { console.error(`This release is not complete:\n  ${problems.join('\n  ')}`); process.exit(1); }
  console.log(`All ${expectedFiles(version).length} files of ${version} are there.`);
}
