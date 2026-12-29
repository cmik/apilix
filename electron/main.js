'use strict';

const { startChannel } = require('./mcp-channel');
const { app, BrowserWindow, shell, ipcMain, dialog, safeStorage, Menu } = require('electron');
const { writeFileAtomicSync } = require('./atomic-write');
const { createNavigationGuard } = require('./navigation-guard');
const { createCloseGuard } = require('./close-guard');
const { createNativeAccess } = require('./native-access');
const { protectStoredSecrets } = require('./stored-secrets');
const path = require('path');
const fs = require('fs');
const net = require('net');
const os = require('os');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

let pty = null;
let ptyLoadError = null;
try {
  pty = require('node-pty');
} catch (err) {
  ptyLoadError = err;
}

const isDev = !app.isPackaged;
// DevTools are always available in dev. In packaged builds they are disabled  
// by default, with an optional runtime override via DISABLE_DEVTOOLS=0.  
const devToolsEnabled = isDev || process.env.DISABLE_DEVTOOLS === '0';

const APP_URL = isDev
  ? 'http://localhost:5173'
  : pathToFileURL(path.join(__dirname, '..', 'packages', 'client', 'dist', 'index.html')).href;
const navigationGuard = createNavigationGuard({ appUrl: APP_URL, openExternal: (url) => shell.openExternal(url) });
app.on('web-contents-created', (_event, contents) => navigationGuard.protect(contents));

/** ipcMain.handle / ipcMain.on for messages of the app's own page only. */
function handleFromApp(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!navigationGuard.isTrustedSender(event)) throw new Error('This page may not use the native functions of Apilix.');
    return handler(event, ...args);
  });
}
function listenFromApp(channel, listener) {
  ipcMain.on(channel, (event, ...args) => { if (navigationGuard.isTrustedSender(event)) listener(event, ...args); });
}

let mainWindow = null;
let serverProcess = null;
let appLoaded = false;
let serverPort = null;
let cdpChromeProcess = null;

const closeGuard = createCloseGuard({
  ask: () => mainWindow?.webContents.send('app:will-close'),
  destroyWindow: () => mainWindow?.destroy(),
  quit: () => app.quit(),
});

function writeLog(msg) {
  try {
    const logPath = path.join(app.getPath('logs'), 'apilix-server.log');
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
  } catch (_) {}
  console.log(msg);
}

// Try `preferred` first; if it is already in use, fall back to an OS-assigned
// ephemeral port (listen on 0) so startup never fails.
function findFreePort(preferred = 65301) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(preferred, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        // Preferred port is taken — ask the OS for any free port.
        const fallback = net.createServer();
        fallback.listen(0, '127.0.0.1', () => {
          const { port } = fallback.address();
          fallback.close(() => resolve(port));
        });
        fallback.on('error', reject);
      } else {
        reject(err);
      }
    });
  });
}

function startServer(port) {
  // Per-launch access token: the server refuses API calls without it; the renderer gets it through the preload.
  // In dev, `npm run server` may already own the port with the token from the environment: use that one.
  process.env.APILIX_ACCESS_TOKEN = (isDev && process.env.APILIX_ACCESS_TOKEN) || require('crypto').randomBytes(32).toString('hex');
  process.env.PORT = String(port);
  process.env.API_PORT = String(port);
  process.env.APILIX_DATA_DIR = app.getPath('userData');

  if (isDev) {
    const { fork } = require('child_process');
    const serverPath = path.join(__dirname, '..', 'packages', 'server', 'index.js');
    serverProcess = fork(serverPath, [], {
      env: { ...process.env, PORT: String(port), APILIX_DATA_DIR: app.getPath('userData') },
      stdio: 'pipe',
    });
    serverProcess.stdout.on('data', (d) => writeLog('[server] ' + d.toString().trim()));
    serverProcess.stderr.on('data', (d) => writeLog('[server:err] ' + d.toString().trim()));
    serverProcess.on('error', (err) => writeLog('Server process error: ' + err));
  } else {
    try {
      const _origError = console.error.bind(console);
      const _origWarn  = console.warn.bind(console);
      console.error = (...args) => { writeLog('[server:err] ' + args.join(' ')); _origError(...args); };
      console.warn  = (...args) => { writeLog('[server:warn] ' + args.join(' ')); _origWarn(...args);  };

      const Module = require('module');
      const serverNodeModules = path.join(process.resourcesPath, 'packages', 'server', 'node_modules');

      if (!fs.existsSync(serverNodeModules)) {
        throw new Error('Server node_modules directory not found: ' + serverNodeModules);
      }

      // Set NODE_PATH and reinitialise module paths.
      process.env.NODE_PATH = process.env.NODE_PATH
        ? process.env.NODE_PATH + path.delimiter + serverNodeModules
        : serverNodeModules;
      if (typeof Module._initPaths === 'function') {
        Module._initPaths();
      }
      // Belt-and-suspenders: directly push to globalPaths in case _initPaths
      // is unavailable or doesn't take effect (known issue on some Electron builds).
      if (Array.isArray(Module.globalPaths) && !Module.globalPaths.includes(serverNodeModules)) {
        Module.globalPaths.unshift(serverNodeModules);
      }

      const serverPath = path.join(process.resourcesPath, 'packages', 'server', 'index.js');
      require(serverPath);
      writeLog('Server started on port ' + port);
    } catch (err) {
      writeLog('Failed to start server: ' + err.stack);
    }
  }
}

function enableWhatsNew(enabled) {
  const item = Menu.getApplicationMenu()?.getMenuItemById('whats-new');
  if (item) item.enabled = enabled;
}

function createWindow() {
  const iconExt = process.platform === 'win32' ? 'ico' : process.platform === 'darwin' ? 'icns' : 'png';
  const iconPath = path.join(__dirname, '..', 'public', `icon.${iconExt}`);

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'Apilix',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
      devTools: devToolsEnabled,
    },
  });

  // Help > What's New needs the app, not the splash screen or a closed window
  mainWindow.webContents.on('did-finish-load', () => {
    enableWhatsNew(!mainWindow.webContents.getURL().endsWith('/splash.html'));
  });

  // The "Unsaved changes" question goes away with the page, without an answer
  mainWindow.webContents.on('did-start-navigation', (details) => {
    if (appLoaded && details.isMainFrame && !details.isSameDocument) closeGuard.pageLost();
  });
  mainWindow.webContents.on('render-process-gone', () => closeGuard.pageLost());

  // Show splash immediately — eliminates blank window during server startup.
  mainWindow.loadFile(path.join(__dirname, 'splash.html'));

  mainWindow.on('closed', () => {
    mainWindow = null;
    enableWhatsNew(false);
    appLoaded = false;
  });

  // Intercept close so the renderer can warn about unsaved tabs.
  // If the splash is still showing (app not loaded yet), allow the window to
  // close naturally (no preventDefault).  Once the app is loaded we prevent
  // default and ask the renderer (see close-guard.js).
  mainWindow.on('close', (e) => {
    if (!appLoaded) {
      return; // Let the OS close the window normally during splash.
    }
    e.preventDefault();
    closeGuard.closeRequested();
  });
}

// What the page may ask: see native-access.js. Its questions are native, so that the page cannot answer them.
const nativeAccess = createNativeAccess({
  dataDir: () => app.getPath('userData'),
  writeJson: (file, data) => writeFileAtomicSync(file, JSON.stringify(data, null, 2)),
  ask: async ({ message, detail }) => {
    const { response } = await dialog.showMessageBox(mainWindow, { type: 'question', message, detail, buttons: ['Allow', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true });
    return response === 0;
  },
});

/** The environment for programs the user drives: without the token of the local server. */
function envForPrograms() {
  const env = { ...process.env };
  delete env.APILIX_ACCESS_TOKEN;
  return env;
}

// Without a folder, Electron opens its dialogs in Downloads each time: go back to the last folder used.
let lastFolder;

// IPC: let the renderer pick an export folder
handleFromApp('choose-export-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose export folder',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: lastFolder,
  });
  if (result.canceled) return null;
  lastFolder = result.filePaths[0];
  nativeAccess.folderPicked(lastFolder);
  return result.filePaths[0];
});

// IPC: write a file into the folder chosen above
handleFromApp('save-file-to-disk', async (_event, { filePath, content }) => {
  fs.writeFileSync(nativeAccess.inPickedFolder(filePath), content, 'utf8');
});

// IPC: open a Save As dialog and write response body to the chosen path
handleFromApp('save-response-file', async (_event, { defaultPath, content }) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save Response',
    defaultPath: lastFolder && defaultPath && !path.isAbsolute(defaultPath) ? path.join(lastFolder, path.basename(defaultPath)) : defaultPath,
  });
  if (result.canceled || !result.filePath) return { canceled: true };
  lastFolder = path.dirname(result.filePath);
  await fs.promises.writeFile(result.filePath, content);
  return { canceled: false, filePath: result.filePath };
});

// ─── Workspace / Persistence IPC ─────────────────────────────────────────────

function getUserDataDir() {
  return app.getPath('userData');
}

// Returns the userData directory path
handleFromApp('get-data-dir', () => getUserDataDir());

// Read and parse a JSON file from disk (one of the files of the page in userData)
handleFromApp('read-json-file', async (_event, { filePath }) => {
  const file = nativeAccess.jsonFile(filePath);
  try {
    const content = fs.readFileSync(file, 'utf8');
    return JSON.parse(content);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
});

// Write JSON data to a file (one of the files of the page in userData); creates parent directories
handleFromApp('write-json-file', async (_event, { filePath, data }) => {
  writeFileAtomicSync(nativeAccess.jsonFile(filePath), JSON.stringify(data, null, 2));
});

// Delete a file (one of the files of the page in userData); no-ops if not found
handleFromApp('delete-file', async (_event, { filePath }) => {
  const file = nativeAccess.jsonFile(filePath);
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
});

// Recursively delete the folder of a workspace, or its git-sync copy
handleFromApp('delete-directory', async (_event, { dirPath }) => {
  const dir = nativeAccess.deletableFolder(dirPath);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
});

// List the snapshots of a workspace
handleFromApp('list-dir', async (_event, { dirPath }) => {
  const dir = nativeAccess.listedFolder(dirPath);
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
});

// Open a file picker dialog for import
handleFromApp('open-file-dialog', async (_event, { filters } = {}) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Open file',
    properties: ['openFile'],
    filters: filters ?? [{ name: 'All Files', extensions: ['*'] }],
    defaultPath: lastFolder,
  });
  if (result.canceled) return null;
  lastFolder = path.dirname(result.filePaths[0]);
  nativeAccess.filePicked(result.filePaths[0]);
  return result.filePaths[0];
});

// Reveal a path in Finder / Explorer
handleFromApp('shell-open-path', async (_event, { dirPath }) => {
  shell.showItemInFolder(nativeAccess.shownFolder(dirPath));
});

// Encrypt a string using OS keychain (safeStorage)
function encryptForThisComputer(value) {
  if (!safeStorage.isEncryptionAvailable()) return null;
  return safeStorage.encryptString(value).toString('base64');
}
handleFromApp('encrypt-string', (_event, { value }) => encryptForThisComputer(value));

// Decrypt a base64-encoded string previously encrypted with encrypt-string
handleFromApp('decrypt-string', (_event, { encrypted }) => {
  if (!safeStorage.isEncryptionAvailable()) return null;
  try {
    return safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
  } catch {
    return null;
  }
});

// Generate short-lived S3 presigned URLs in the main process so credentials
// never need to be exposed to the renderer.
handleFromApp('get-presigned-url', async (_event, payload) => {
  const {
    operation,
    bucket,
    region,
    keyId,
    secret,
    objectKey,
    endpoint,
  } = payload ?? {};

  if (!operation || !bucket || !keyId || !secret || !objectKey) {
    throw new Error('Missing required fields for presigned URL generation');
  }
  if (!endpoint && !region) {
    throw new Error('Either region (for AWS S3) or endpoint (for MinIO) is required');
  }

  if (!['GET', 'PUT', 'HEAD'].includes(operation)) {
    throw new Error(`Unsupported S3 operation: ${operation}`);
  }

  const { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

  const clientConfig = {
    region: region || 'us-east-1',
    credentials: {
      accessKeyId: keyId,
      secretAccessKey: secret,
    },
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
  };

  const client = new S3Client(clientConfig);

  const commandByOperation = {
    GET: new GetObjectCommand({ Bucket: bucket, Key: objectKey }),
    PUT: new PutObjectCommand({ Bucket: bucket, Key: objectKey, ContentType: 'application/json' }),
    HEAD: new HeadObjectCommand({ Bucket: bucket, Key: objectKey }),
  };

  return getSignedUrl(client, commandByOperation[operation], { expiresIn: 60 });
});

// Read a text file the user picked with open-file-dialog
handleFromApp('read-text-file', async (_event, { filePath }) => {
  const file = nativeAccess.pickedFile(filePath);
  const stats = fs.statSync(file);
  if (stats.size > 1024 * 1024) throw new Error('File too large (max 1 MB)');
  return fs.readFileSync(file, 'utf8');
});

// Poll the Express health endpoint using Node's built-in http module.
// Returns true as soon as it responds 200, false after 500 ms or on error.
function checkServerReady(port) {
  return new Promise((resolve) => {
    const req = require('http').get(`http://127.0.0.1:${port}/api/health`, (res) => {
      resolve(res.statusCode === 200);
      res.resume();
    });
    req.on('error', () => resolve(false));
    req.setTimeout(500, () => { req.destroy(); resolve(false); });
  });
}

// Poll health endpoint then navigate the window to the real app URL.
async function waitAndLoadApp(port) {
  // Run health polling and a minimum splash display time concurrently.
  // The minimum ensures the splash is always visible long enough to be seen,
  // even when the server is already warm (e.g. macOS reopen-from-tray).
  const minDelay = new Promise(r => setTimeout(r, 600));

  const pollReady = async () => {
    for (let i = 0; i < 40; i++) {
      if (await checkServerReady(port)) return;
      await new Promise(r => setTimeout(r, 200));
    }
  };

  await Promise.all([pollReady(), minDelay]);

  if (mainWindow) {
    appLoaded = true;
    mainWindow.loadURL(APP_URL);
    mainWindow.webContents.once('did-finish-load', () => setTimeout(encryptOlderFiles, 3000));
  }
}

// Credentials saved in plain text by an older version (see stored-secrets.js)
async function encryptOlderFiles() {
  try {
    const coreDir = isDev
      ? path.join(__dirname, '..', 'packages', 'core')
      : path.join(process.resourcesPath, 'packages', 'server', 'node_modules', '@apilix', 'core');
    const result = await protectStoredSecrets({
      dataDir: app.getPath('userData'),
      core: require(path.join(coreDir, 'src', 'stored-secrets.js')),
      encrypt: encryptForThisComputer,
    });
    if (result.files || result.failed || !result.available) writeLog(`Stored credentials: ${result.files} file(s) encrypted, ${result.failed} failed, encryption ${result.available ? 'available' : 'not available'}`);
  } catch (err) {
    writeLog('Could not encrypt the stored credentials: ' + err.message);
  }
}

function buildAppMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    // On macOS the first item is always the app menu
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),
    { role: 'editMenu' },
    devToolsEnabled
      ? { role: 'viewMenu' }
      : {
          label: 'View',
          submenu: [
            { role: 'reload' },
            { role: 'forceReload' },
            { type: 'separator' },
            { role: 'resetZoom' },
            { role: 'zoomIn' },
            { role: 'zoomOut' },
            { type: 'separator' },
            { role: 'togglefullscreen' },
          ],
        },
    { role: 'windowMenu' },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Wiki',
          click: () => shell.openExternal('https://github.com/cmik/apilix/wiki'),
        },
        {
          id: 'whats-new',
          label: "What's New",
          enabled: false, // until the app is loaded in the window
          click: () => mainWindow?.webContents.send('app:show-whats-new'),
        },
        {
          label: 'Check for Update',
          click: () => shell.openExternal('https://github.com/cmik/apilix/releases/latest'),
        },
        ...(devToolsEnabled ? [
          { type: 'separator' },
          {
            label: 'Open DevTools',
            accelerator: 'CmdOrCtrl+Shift+I',
            click: () => mainWindow?.webContents.openDevTools(),
          },
        ] : []),
        { type: 'separator' },
        {
          label: `About Apilix`,
          click: () => {
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'About Apilix',
              message: `Apilix v${app.getVersion()}`,
              detail: 'API Lightweight Interface eXplorer\nhttps://github.com/cmik/apilix',
              buttons: ['OK'],
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}


// ── Agent access (MCP channel) ────────────────────────────────────────────────
// Off unless the user turns it on; the choice is kept in <userData>/mcp-access.json. Requests from `apilix mcp --app`
// are handed to the renderer (which owns the workspace state) and its answer goes back over the channel.
let mcpChannel = null;
const mcpPending = new Map();
let mcpSeq = 0;
const mcpFlagFile = () => path.join(app.getPath('userData'), 'mcp-access.json');

function mcpDispatch(method, params) {
  return new Promise((resolve, reject) => {
    if (!mainWindow || mainWindow.isDestroyed()) { const e = new Error('The Apilix window is closed.'); e.code = 'EAPPCLOSED'; reject(e); return; }
    const reqId = ++mcpSeq;
    const timer = setTimeout(() => { mcpPending.delete(reqId); const e = new Error('The app did not answer in time.'); e.code = 'ETIMEOUT'; reject(e); }, 125000);
    mcpPending.set(reqId, { resolve, reject, timer });
    mainWindow.webContents.send('mcp:request', { reqId, method, params });
  });
}

async function setMcpAccess(enabled, persist = true) {
  if (enabled && !mcpChannel) mcpChannel = await startChannel({ dataDir: app.getPath('userData'), dispatch: mcpDispatch });
  if (!enabled && mcpChannel) { const c = mcpChannel; mcpChannel = null; await c.close(); }
  if (persist) writeFileAtomicSync(mcpFlagFile(), JSON.stringify({ enabled: !!enabled }));
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mcp:state', { enabled: !!enabled });
  return !!enabled;
}

handleFromApp('mcp-get-access', () => ({ enabled: !!mcpChannel }));
handleFromApp('mcp-set-access', (_e, { enabled }) => setMcpAccess(!!enabled));
listenFromApp('mcp:response', (_e, { reqId, result, error }) => {
  const p = mcpPending.get(reqId);
  if (!p) return;
  mcpPending.delete(reqId); clearTimeout(p.timer);
  if (error) { const e = new Error(error.message || 'Failed'); e.code = error.code || 'EFAILED'; p.reject(e); } else p.resolve(result);
});

app.whenReady().then(async () => {
  // In dev, keep port 3001 so Vite's proxy config stays valid.
  // In production, prefer port 65301 (stable across restarts for OAuth redirect
  // URL registration) and fall back to a random port only if 65301 is taken.
  const port = isDev ? 3001 : await findFreePort(65301);
  serverPort = port;
  writeLog('Using port ' + port);
  startServer(port);
  createWindow();
  try { if (JSON.parse(fs.readFileSync(mcpFlagFile(), 'utf8')).enabled) await setMcpAccess(true, false); } catch { /* off */ }
  buildAppMenu();
  waitAndLoadApp(port);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
      waitAndLoadApp(serverPort);
    }
  });
});

// IPC: spawn Chrome with remote debugging enabled for CDP capture
handleFromApp('cdp-launch-chrome', async (_event, { chromePath, port }) => {
  if (cdpChromeProcess) return { ok: true, alreadyRunning: true };
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('The port must be a number from 1024 to 65535');
  const program = await nativeAccess.browser(chromePath);
  if (cdpChromeProcess) return { ok: true, alreadyRunning: true }; // started while the question was open
  const { spawn } = require('child_process');
  cdpChromeProcess = spawn(program, [
    `--remote-debugging-port=${port}`,
    '--user-data-dir=/tmp/apilix-cdp',
    '--no-first-run',
    '--no-default-browser-check',
  ], { detached: false, env: envForPrograms() });
  cdpChromeProcess.on('exit', () => { cdpChromeProcess = null; });
  cdpChromeProcess.on('error', (err) => { writeLog('CDP Chrome error: ' + err.message); cdpChromeProcess = null; });
  return { ok: true };
});

// IPC: kill the Chrome process launched for CDP capture
handleFromApp('cdp-kill-chrome', async () => {
  if (cdpChromeProcess) {
    try { cdpChromeProcess.kill(); } catch (_) {}
    cdpChromeProcess = null;
  }
  return { ok: true };
});

// ─── Terminal IPC ─────────────────────────────────────────────────────────────


/** Map of sessionId -> { proc, shell, cwd, pid } */
const terminalSessions = new Map();

function getDefaultShell() {
  if (process.platform === 'win32') return process.env.COMSPEC || 'cmd.exe';
  if (process.env.SHELL) return process.env.SHELL;
  // .desktop launches on Linux often omit SHELL; prefer POSIX sh there.
  return process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh';
}

function resolveTerminalCwd(requestedCwd) {
  const homedir = os.homedir();
  if (!requestedCwd) return homedir;
  try {
    const stats = fs.statSync(requestedCwd);
    if (stats.isDirectory()) return requestedCwd;
  } catch (_) {}
  return homedir;
}

let terminalAsked = false; // two clicks on Start must not open two shells
handleFromApp('terminal-start', async (_event, rawOpts = {}) => {
  if (!pty || typeof pty.spawn !== 'function') {
    const details = ptyLoadError ? ` (${ptyLoadError.message})` : '';
    throw new Error(`Integrated terminal is unavailable because node-pty could not be loaded${details}.`);
  }
  if (terminalAsked) throw new Error('A question about the terminal is already open');
  terminalAsked = true;
  try { await nativeAccess.terminal(); } finally { terminalAsked = false; }
  const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  // Validate shellPath: must be an absolute path to an existing file.
  const shell = (() => {
    const candidate = opts.shellPath;
    if (candidate && typeof candidate === 'string' && path.isAbsolute(candidate)) {
      try { if (fs.statSync(candidate).isFile()) return candidate; } catch (_) {}
    }
    return getDefaultShell();
  })();
  const workingDir = resolveTerminalCwd(opts.cwd);
  const sessionId = crypto.randomUUID();
  const cols = Number.isFinite(opts.cols) && opts.cols > 0 ? Math.floor(opts.cols) : 80;
  const rows = Number.isFinite(opts.rows) && opts.rows > 0 ? Math.floor(opts.rows) : 24;

  const proc = pty.spawn(shell, [], {
    name: 'xterm-256color',
    cols,
    rows,
    cwd: workingDir,
    env: envForPrograms(),
  });

  terminalSessions.set(sessionId, { proc, shell, cwd: workingDir, pid: proc.pid });

  proc.onData((data) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('terminal-data', sessionId, data);
    }
  });

  proc.onExit(({ exitCode }) => {
    terminalSessions.delete(sessionId);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('terminal-exit', sessionId, exitCode ?? null);
    }
  });

  return { sessionId, pid: proc.pid, cwd: workingDir, shell };
});

handleFromApp('terminal-input', async (_event, payload = {}) => {
  if (!payload || typeof payload !== 'object') return { ok: false };
  const { sessionId, data } = payload;
  if (!sessionId || typeof sessionId !== 'string') return { ok: false };
  if (typeof data !== 'string') return { ok: false };
  const session = terminalSessions.get(sessionId);
  if (session) {
    session.proc.write(data);
  }
  return { ok: true };
});

handleFromApp('terminal-resize', async (_event, payload = {}) => {
  if (!payload || typeof payload !== 'object') return { ok: false };
  const { sessionId, cols, rows } = payload;
  if (!sessionId || typeof sessionId !== 'string') return { ok: false };
  if (!Number.isFinite(cols) || !Number.isFinite(rows)) return { ok: false };
  const session = terminalSessions.get(sessionId);
  if (session) {
    session.proc.resize(Math.max(1, Math.floor(cols)), Math.max(1, Math.floor(rows)));
  }
  return { ok: true };
});

handleFromApp('terminal-stop', async (_event, payload = {}) => {
  if (!payload || typeof payload !== 'object') return { ok: false };
  const { sessionId } = payload;
  if (!sessionId || typeof sessionId !== 'string') return { ok: false };
  const session = terminalSessions.get(sessionId);
  if (session) {
    try { session.proc.kill(); } catch (_) {}
    terminalSessions.delete(sessionId);
  }
  return { ok: true };
});

function killAllTerminalSessions() {
  for (const [, session] of terminalSessions) {
    try { session.proc.kill(); } catch (_) {}
  }
  terminalSessions.clear();
}

// Renderer confirmed it is safe to close.
listenFromApp('app:close-response', (_, { confirmed }) => {
  closeGuard.answered(!!confirmed);
});
// The renderer is showing the "Unsaved changes" question: the user takes the time they need.
listenFromApp('app:close-asking', () => closeGuard.userIsAsked());

app.on('window-all-closed', () => {
  killAllTerminalSessions();
  if (serverProcess) {
    serverProcess.kill();
    serverProcess = null;
  }
  closeGuard.windowsClosed({ keepRunning: process.platform === 'darwin' });
});

app.on('before-quit', () => closeGuard.quitRequested());

// Not in before-quit: the user can still cancel the quit there, and must find the terminals and MCP access running.
app.on('will-quit', (e) => {
  if (mcpChannel) {
    const channel = mcpChannel;
    mcpChannel = null;
    e.preventDefault();
    // a later turn: Electron ignores a quit asked for while it is still cancelling this one
    channel.close().catch(() => {}).finally(() => setImmediate(() => app.quit()));
    return;
  }
  killAllTerminalSessions();
  if (serverProcess) {
    serverProcess.kill();
    serverProcess = null;
  }
  if (cdpChromeProcess) {
    try { cdpChromeProcess.kill(); } catch (_) {}
    cdpChromeProcess = null;
  }
});
