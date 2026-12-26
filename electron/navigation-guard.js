'use strict';

/**
 * The windows of the app only ever show the app: its preload gives the page native functions, so no other page may
 * take its place. Web links go to the default browser.
 */
const { fileURLToPath } = require('url');

function filePathOf(url) {
  try { return fileURLToPath(url.split(/[?#]/, 1)[0]); } catch (_) { return null; }
}

/** `appUrl`: where the app is loaded from (a file: URL, or the dev server). */
function createNavigationGuard({ appUrl, openExternal }) {
  const appFile = appUrl.startsWith('file:') ? filePathOf(appUrl) : null;
  const appOrigin = appFile ? null : new URL(appUrl).origin;
  // Windows paths ignore the case (the drive letter can come back in another one)
  const sameFile = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

  function isAppUrl(url) {
    if (typeof url !== 'string') return false;
    if (appFile) {
      const file = url.startsWith('file:') ? filePathOf(url) : null;
      return !!file && sameFile(file, appFile);
    }
    try { return new URL(url).origin === appOrigin; } catch (_) { return false; }
  }

  function openOutside(url) {
    if (/^(https?:\/\/|mailto:)/i.test(url)) Promise.resolve(openExternal(url)).catch(() => {});
  }

  /** To call on every webContents, the child windows included. */
  function protect(contents) {
    contents.on('will-navigate', (event, legacyUrl) => {
      const url = event.url ?? legacyUrl;
      if (isAppUrl(url)) return;
      event.preventDefault();
      openOutside(url);
    });
    contents.on('will-redirect', (event, legacyUrl, _inPlace, legacyMain) => {
      if (!(event.isMainFrame ?? legacyMain)) return;
      if (!isAppUrl(event.url ?? legacyUrl)) event.preventDefault();
    });
    // blank windows are the app's own (Console pop-out)
    contents.setWindowOpenHandler(({ url }) => {
      if (!url || url === 'about:blank') return { action: 'allow' };
      openOutside(url);
      return { action: 'deny' };
    });
  }

  /** True when an IPC message comes from the app itself: its page, and not a frame inside it. */
  function isTrustedSender(event) {
    const frame = event && event.senderFrame;
    return !!frame && !frame.parent && isAppUrl(frame.url);
  }

  return { isAppUrl, protect, isTrustedSender };
}

module.exports = { createNavigationGuard };
