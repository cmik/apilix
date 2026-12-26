'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createNavigationGuard } = require('./navigation-guard');

const file = path.resolve('/opt/My App #1/dist/index.html');
const appUrl = pathToFileURL(file).href;

function setup(url = appUrl) {
  const opened = [];
  const guard = createNavigationGuard({ appUrl: url, openExternal: (u) => { opened.push(u); } });
  const contents = new EventEmitter();
  contents.setWindowOpenHandler = (fn) => { contents.open = fn; };
  guard.protect(contents);
  const go = (type, target, extra = {}) => { let stopped = false; contents.emit(type, { url: target, isMainFrame: true, preventDefault: () => { stopped = true; }, ...extra }); return stopped; };
  return { guard, contents, opened, go };
}

test('the app page may reload; any other page is refused', () => {
  const { opened, go } = setup();
  assert.equal(go('will-navigate', appUrl), false);
  assert.equal(go('will-navigate', `${appUrl}?a=1#b`), false);
  assert.equal(go('will-navigate', 'https://example.test/x'), true);
  assert.equal(go('will-navigate', pathToFileURL(path.resolve('/tmp/other.html')).href), true);
  assert.equal(go('will-navigate', 'data:text/html,x'), true);
  assert.deepEqual(opened, ['https://example.test/x']);
});

test('dev server: same origin only', () => {
  const { guard } = setup('http://localhost:5173');
  assert.ok(guard.isAppUrl('http://localhost:5173/?x=1'));
  assert.ok(!guard.isAppUrl('http://localhost:5174/'));
  assert.ok(!guard.isAppUrl('http://localhost:5173@example.test/'));
});

test('redirects of the main frame are checked, those of a frame inside it are left alone', () => {
  const { go } = setup();
  assert.equal(go('will-redirect', 'https://example.test/'), true);
  assert.equal(go('will-redirect', 'https://example.test/', { isMainFrame: false }), false);
});

test('new windows: blank ones are allowed, links go to the browser, the rest is refused', () => {
  const { contents, opened } = setup();
  assert.equal(contents.open({ url: 'about:blank' }).action, 'allow');
  for (const url of ['https://example.test/', 'mailto:a@example.test', 'file:///etc/hosts', 'custom:run']) assert.equal(contents.open({ url }).action, 'deny');
  assert.deepEqual(opened, ['https://example.test/', 'mailto:a@example.test']);
});

test('native functions: only the top page of the app', () => {
  const { guard } = setup();
  assert.ok(guard.isTrustedSender({ senderFrame: { url: appUrl, parent: null } }));
  assert.ok(!guard.isTrustedSender({ senderFrame: { url: appUrl, parent: {} } }));
  assert.ok(!guard.isTrustedSender({ senderFrame: { url: 'https://example.test/', parent: null } }));
  assert.ok(!guard.isTrustedSender({ senderFrame: null }));
});
