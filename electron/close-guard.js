'use strict';

/**
 * Closing the window and quitting the app. The renderer is asked first (it may hold unsaved tabs):
 *  - no answer within `timeoutMs`: the page is hung, the window is closed anyway;
 *  - it says it is asking the user: wait for the user, however long that takes;
 *  - it answers: close the window, or keep everything as it was.
 * On macOS closing the last window does not quit, and holding the window back cancels the quit that asked for it: that
 * intention is kept here, so the quit goes on once the window is closed.
 */
function createCloseGuard({ ask, destroyWindow, quit, timeoutMs = 5000 }) {
  let quitting = false;
  let timer = null;
  const stopTimer = () => { clearTimeout(timer); timer = null; };
  return {
    quitRequested() { quitting = true; },
    closeRequested() {
      stopTimer();
      ask();
      timer = setTimeout(() => { timer = null; destroyWindow(); }, timeoutMs);
    },
    userIsAsked() { stopTimer(); },
    answered(confirmed) {
      stopTimer();
      if (confirmed) destroyWindow();
      else quitting = false;
    },
    /** The page was reloaded or crashed: a question it was showing is gone, and so is the quit that waited for it. */
    pageLost() { stopTimer(); quitting = false; },
    windowsClosed({ keepRunning }) { if (quitting || !keepRunning) quit(); },
  };
}

module.exports = { createCloseGuard };
