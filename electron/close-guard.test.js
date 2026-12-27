'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCloseGuard } = require('./close-guard');

function setup() {
  const log = [];
  const guard = createCloseGuard({ ask: () => log.push('ask'), destroyWindow: () => log.push('destroy'), quit: () => log.push('quit'), timeoutMs: 20 });
  return { guard, log };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a page that never answers does not keep the window open', async () => {
  const { guard, log } = setup();
  guard.closeRequested();
  await wait(60);
  assert.deepEqual(log, ['ask', 'destroy']);
});

test('the window stays open while the user is asked', async () => {
  const { guard, log } = setup();
  guard.closeRequested();
  guard.userIsAsked();
  await wait(60);
  assert.deepEqual(log, ['ask']);
  guard.answered(true);
  assert.deepEqual(log, ['ask', 'destroy']);
});

test('a quit goes on once the window is closed, on macOS too', () => {
  const { guard, log } = setup();
  guard.quitRequested();
  guard.closeRequested();
  guard.answered(true);
  guard.windowsClosed({ keepRunning: true });
  assert.deepEqual(log, ['ask', 'destroy', 'quit']);
});

test('a quit that the user cancelled is forgotten', async () => {
  const { guard, log } = setup();
  guard.quitRequested();
  guard.closeRequested();
  guard.answered(false);
  await wait(60);
  guard.closeRequested();
  guard.answered(true);
  guard.windowsClosed({ keepRunning: true });
  assert.deepEqual(log, ['ask', 'ask', 'destroy']);
});

test('a quit whose question went away with the page is forgotten', async () => {
  const { guard, log } = setup();
  guard.quitRequested();
  guard.closeRequested();
  guard.userIsAsked();
  guard.pageLost();
  guard.closeRequested();
  guard.answered(true);
  guard.windowsClosed({ keepRunning: true });
  assert.deepEqual(log, ['ask', 'ask', 'destroy']);
});

test('closing the last window quits where the app does not stay in the Dock', () => {
  const { guard, log } = setup();
  guard.windowsClosed({ keepRunning: false });
  assert.deepEqual(log, ['quit']);
});
