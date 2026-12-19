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
