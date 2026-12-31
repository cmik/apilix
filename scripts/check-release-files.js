#!/usr/bin/env node
'use strict';

// node scripts/check-release-files.js <folder> [tag]
// node scripts/check-release-files.js --tag <tag>             (only compares the tag with package.json)
// node scripts/check-release-files.js --newer <tag> [other]   (exit code 0 when tag is the newer version)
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
  'apilix-macos-arm64',
  'apilix-win.exe',
];

/** @returns {string[]} what is wrong, empty when the release can go out */
function releaseProblems(folder, version, tag) {
  const problems = [];
  if (tagProblem(version, tag)) problems.push(tagProblem(version, tag));
  const found = new Map(fs.readdirSync(folder, { withFileTypes: true }).map((e) => [e.name, e.isFile() ? fs.statSync(path.join(folder, e.name)).size : 0]));
  for (const name of expectedFiles(version)) {
    if (!found.has(name)) problems.push(`missing: ${name}`);
    else if (found.get(name) < MIN_BYTES) problems.push(`too small to be right: ${name} (${found.get(name)} bytes)`);
    found.delete(name);
  }
  for (const name of found.keys()) problems.push(`not expected: ${name}`);
  return problems;
}

/** Is version tag `a` newer than `b`? Everything is newer than nothing, and 1.0.0 is newer than 1.0.0-beta.40. */
function isNewer(a, b) {
  if (!b) return true;
  const parts = (tag) => {
    const [main, ...pre] = tag.replace(/^v/, '').split('-');
    return [main, pre.join('-')];
  };
  const [[mainA, preA], [mainB, preB]] = [parts(a), parts(b)];
  const order = (x, y) => x.localeCompare(y, 'en', { numeric: true });
  if (mainA !== mainB) return order(mainA, mainB) > 0;
  if (!preA || !preB) return !preA && Boolean(preB);
  return order(preA, preB) > 0;
}

const tagProblem = (version, tag) => (tag && tag !== `v${version}` ? `the tag ${tag} is not the version of package.json (v${version})` : '');

module.exports = { expectedFiles, isNewer, releaseProblems };

if (require.main === module) {
  const [folder, tag, other] = process.argv.slice(2);
  if (folder === '--newer') process.exit(isNewer(tag, other) ? 0 : 1);
  const { version } = require('../package.json');
  if (folder === '--tag') {
    const problem = tagProblem(version, tag);
    if (problem) console.error(problem);
    process.exit(problem ? 1 : 0);
  }
  const problems = releaseProblems(folder, version, tag);
  if (problems.length) { console.error(`This release is not complete:\n  ${problems.join('\n  ')}`); process.exit(1); }
  console.log(`All ${expectedFiles(version).length} files of ${version} are there.`);
}
