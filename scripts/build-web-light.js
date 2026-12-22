#!/usr/bin/env node
'use strict';

// Builds the web-light client (no server, no Electron) and puts the static host's
// security headers next to index.html. Output: packages/client/dist
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'packages', 'client', 'dist');

const build = spawnSync('npm', ['run', 'build', '-w', '@apilix/client'], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: { ...process.env, VITE_APILIX_LIGHT: '1' },
});
if (build.status !== 0) process.exit(build.status || 1);

fs.copyFileSync(path.join(root, 'deploy', 'web-light', '_headers'), path.join(dist, '_headers'));
console.log('web-light build ready in ' + dist);
