'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('the CLI and the MCP server announce the version of the release', () => {
  const { version } = require('../../../package.json');
  for (const name of ['cli', 'mcp']) assert.equal(require(`../../${name}/package.json`).version, version, `packages/${name}/package.json`);
});
