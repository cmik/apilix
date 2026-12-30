'use strict';

/**
 * What the page of the app may ask of the native side. The page only gets its own files in the data folder, the files
 * and folders the user picked in a native dialog, and programs the user agreed to in a native question: a page that was
 * tampered with cannot choose for the user.
 */
const path = require('path');
const fs = require('fs');

const NAME = '[^/.][^/]*'; // one name, not hidden; the path was made absolute before
const JSON_FILES = [
  /^(settings|workspaces|sync-config|sync-activity|ai-config|mcp-journal)\.json$/,
  new RegExp(`^workspaces/${NAME}\\.json$`),
  new RegExp(`^workspaces/${NAME}/${NAME}\\.json$`),
  new RegExp(`^workspaces/${NAME}/snapshots/${NAME}\\.json$`),
  new RegExp(`^workspaces-trash/${NAME}\\.json$`),
];
const DELETABLE_FOLDERS = [new RegExp(`^(git-sync/)?workspaces/${NAME}$`)];
const LISTED_FOLDERS = [new RegExp(`^workspaces/${NAME}$`), new RegExp(`^workspaces/${NAME}/snapshots$`)];
const SHOWN_FOLDERS = [/^$/, new RegExp(`^workspaces/${NAME}$`)];

const APPROVALS_FILE = 'native-approvals.json'; // not in JSON_FILES: the page cannot approve anything itself

const text = (value) => {
  if (typeof value !== 'string' || value === '' || value.includes('\0')) throw new Error('A path is expected');
  return value;
};

/** Browsers as they are installed: started without a question. */
function knownBrowsers(platform, env) {
  if (platform === 'darwin') {
    return ['Google Chrome', 'Google Chrome Canary', 'Chromium', 'Microsoft Edge', 'Brave Browser'].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`);
  }
  if (platform === 'win32') {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
    const apps = ['Google\\Chrome\\Application\\chrome.exe', 'Chromium\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'];
    return roots.flatMap((r) => apps.map((a) => path.win32.join(r, a)));
  }
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'].flatMap((n) => [`/usr/bin/${n}`, `/usr/local/bin/${n}`, `/snap/bin/${n}`]);
}

/**
 * @param {{ dataDir: () => string, ask: (question: { message: string, detail: string }) => Promise<boolean>,
 *   writeJson: (file: string, data: unknown) => void, platform?: string, env?: object }} deps
 */
function createNativeAccess({ dataDir, ask, writeJson, platform = process.platform, env = process.env }) {
  const pickedFiles = new Set();
  const pickedFolders = new Set();
  const same = (p) => (platform === 'win32' ? p.toLowerCase() : p);

  function inData(target, patterns) {
    const full = path.resolve(text(target));
    const relative = path.relative(path.resolve(dataDir()), full);
    if (path.isAbsolute(relative) || !patterns.some((p) => p.test(relative.split(path.sep).join('/')))) {
      throw new Error('The page may not use this file of the data folder');
    }
    return full;
  }

  const isFile = (file) => { try { return fs.statSync(file).isFile(); } catch { return false; } };
  /** The full path of a program, given as such or as a bare name to look up in PATH; '' when there is none. */
  function findProgram(program) {
    if (path.isAbsolute(program)) return isFile(program) ? program : '';
    if (/[\\/]/.test(program)) return '';
    return String(env.PATH || '').split(path.delimiter).filter((d) => path.isAbsolute(d)).map((d) => path.join(d, program)).find(isFile) || '';
  }

  const approvalsFile = () => path.join(dataDir(), APPROVALS_FILE);
  function approvals() {
    try {
      const doc = JSON.parse(fs.readFileSync(approvalsFile(), 'utf8'));
      return { terminal: doc.terminal === true, programs: Array.isArray(doc.programs) ? doc.programs.filter((p) => typeof p === 'string') : [] };
    } catch { return { terminal: false, programs: [] }; }
  }

  // one question at a time for a same subject: a second click waits for the first answer
  const asking = new Map();
  function once(key, question, remember) {
    if (!asking.has(key)) {
      asking.set(key, Promise.resolve().then(() => ask(question)).then((yes) => {
        if (yes === true) writeJson(approvalsFile(), remember(approvals()));
        return yes === true;
      }).finally(() => asking.delete(key)));
    }
    return asking.get(key);
  }

  return {
    jsonFile: (file) => inData(file, JSON_FILES),
    deletableFolder: (dir) => inData(dir, DELETABLE_FOLDERS),
    listedFolder: (dir) => inData(dir, LISTED_FOLDERS),
    shownFolder: (dir) => inData(dir, SHOWN_FOLDERS),

    filePicked(file) { pickedFiles.add(same(path.resolve(file))); },
    folderPicked(dir) { pickedFolders.add(same(path.resolve(dir))); },
    /** A file the user picked in a dialog since the app started. */
    pickedFile(file) {
      const full = path.resolve(text(file));
      if (!pickedFiles.has(same(full))) throw new Error('This file was not picked in a dialog of Apilix');
      return full;
    },
    /** A file directly in a folder the user picked in a dialog since the app started. */
    inPickedFolder(file) {
      const full = path.resolve(text(file));
      if (!pickedFolders.has(same(path.dirname(full)))) throw new Error('This folder was not picked in a dialog of Apilix');
      return full;
    },

    /** The browser to start for the capture; asks once for a program that is not a usual browser. */
    async browser(program) {
      const full = findProgram(text(program));
      if (!full) throw new Error('The browser was not found: give the path of its program');
      const normal = path.normalize(full);
      if ([...knownBrowsers(platform, env), ...approvals().programs].some((p) => same(p) === same(normal))) return normal;
      const yes = await once(`program:${normal}`, {
        message: 'Start this program as the capture browser?',
        detail: `${normal}\n\nApilix starts it with its remote control on. Allow it only if it is a browser you chose.`,
      }, (a) => ({ ...a, programs: [...a.programs, normal] }));
      if (!yes) throw new Error('This program was not allowed');
      return normal;
    },

    /** Asked once, at the first terminal: it can run any command. */
    async terminal() {
      if (approvals().terminal) return;
      const yes = await once('terminal', {
        message: 'Open a terminal in Apilix?',
        detail: 'A terminal can run any command on this computer. Allow it only if you have just asked for it. Apilix will not ask again.',
      }, (a) => ({ ...a, terminal: true }));
      if (!yes) throw new Error('The terminal was not allowed');
    },
  };
}

module.exports = { createNativeAccess, knownBrowsers, APPROVALS_FILE };
