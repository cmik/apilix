// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { canCapture, hasFileDialog, hasTerminal, isRemoteBrowser } from './desktopFeatures';

const w = window as unknown as { electronAPI?: unknown };
afterEach(() => { delete w.electronAPI; });

describe('desktopFeatures', () => {
  it('has nothing in a plain browser', () => {
    expect(canCapture()).toBe(false);
    expect(hasTerminal()).toBe(false);
    expect(hasFileDialog()).toBe(false);
  });

  it('follows what the desktop app exposes, one feature at a time', () => {
    w.electronAPI = { cdpLaunchChrome: () => {}, openFileDialog: () => {} };
    expect(canCapture()).toBe(true);
    expect(hasFileDialog()).toBe(true);
    expect(hasTerminal()).toBe(false);
    w.electronAPI = { terminalStart: () => {} };
    expect(hasTerminal()).toBe(true);
    expect(canCapture()).toBe(false);
  });

  it('is not a remote browser on localhost (jsdom), nor inside the desktop app', () => {
    expect(isRemoteBrowser()).toBe(false);
    w.electronAPI = {};
    expect(isRemoteBrowser()).toBe(false);
  });
});

describe('isRemoteBrowser: other spellings of this computer', () => {
  it.each([['127.0.0.2', false], ['0.0.0.0', false], ['app.localhost', false], ['192.168.0.48', true], ['mac-mini.local', true]])('%s -> remote %s', (host, remote) => {
    const orig = window.location;
    Object.defineProperty(window, 'location', { value: { ...orig, hostname: host }, configurable: true });
    try { expect(isRemoteBrowser()).toBe(remote); } finally { Object.defineProperty(window, 'location', { value: orig, configurable: true }); }
  });
});
