#!/usr/bin/env node
'use strict';

// npm start: the API server and the dev server of the page; with --electron (npm run electron:dev) the desktop app too.
// They share an access token made for this run (or the APILIX_ACCESS_TOKEN of the environment): the API server refuses
// the calls of other sites open in the browser. A program of this computer can still read it in the page.
const crypto = require('node:crypto');
const path = require('node:path');
const { default: concurrently } = require('concurrently'); // the named export has neither output nor signals

const env = { ...process.env, APILIX_ACCESS_TOKEN: process.env.APILIX_ACCESS_TOKEN || crypto.randomBytes(32).toString('hex') };
const commands = [
  { name: 'SERVER', command: 'npm run server', prefixColor: 'bgYellow.bold', env },
  { name: 'CLIENT', command: 'npm run client', prefixColor: 'bgCyan.bold', env },
  ...(process.argv.includes('--electron') ? [{ name: 'ELECTRON', command: 'wait-on http://localhost:5173 && electron .', prefixColor: 'bgMagenta.bold', env }] : []),
];

// when one stops, so do the others
concurrently(commands, { prefix: '[{name}]', killOthers: ['success', 'failure'], cwd: path.join(__dirname, '..') })
  .result.then(() => process.exit(0), () => process.exit(1)); // stopped with Ctrl+C: 1, as before
