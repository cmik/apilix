'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  serverPort: process.env.API_PORT ? parseInt(process.env.API_PORT, 10) : null,
  serverToken: process.env.APILIX_ACCESS_TOKEN || null,
  // ── Existing ──────────────────────────────────────────────────────────────
  chooseExportFolder: () => ipcRenderer.invoke('choose-export-folder'),
  saveFileToDisk: (filePath, content) =>
    ipcRenderer.invoke('save-file-to-disk', { filePath, content }),
  saveResponseFile: (defaultPath, content) =>
    ipcRenderer.invoke('save-response-file', { defaultPath, content }),
  // ── Workspace / Persistence ───────────────────────────────────────────────
  getDataDir: () => ipcRenderer.invoke('get-data-dir'),
  readJsonFile: (filePath) => ipcRenderer.invoke('read-json-file', { filePath }),
  writeJsonFile: (filePath, data) => ipcRenderer.invoke('write-json-file', { filePath, data }),
  deleteFile: (filePath) => ipcRenderer.invoke('delete-file', { filePath }),
  deleteDirectory: (dirPath) => ipcRenderer.invoke('delete-directory', { dirPath }),
  listDir: (dirPath) => ipcRenderer.invoke('list-dir', { dirPath }),
  openFileDialog: (filters) => ipcRenderer.invoke('open-file-dialog', { filters }),
  readTextFile: (filePath) => ipcRenderer.invoke('read-text-file', { filePath }),
  shellOpenPath: (dirPath) => ipcRenderer.invoke('shell-open-path', { dirPath }),
  encryptString: (value) => ipcRenderer.invoke('encrypt-string', { value }),
  decryptString: (encrypted) => ipcRenderer.invoke('decrypt-string', { encrypted }),
  getPresignedUrl: (payload) => ipcRenderer.invoke('get-presigned-url', payload),
  // ── CDP Browser Capture ───────────────────────────────────────────────────
  cdpLaunchChrome: (chromePath, port) => ipcRenderer.invoke('cdp-launch-chrome', { chromePath, port }),
  cdpKillChrome: () => ipcRenderer.invoke('cdp-kill-chrome'),
  // ── DevTools ──────────────────────────────────────────────────────────────
  openDevTools: () => ipcRenderer.invoke('open-devtools'),
  // ── Terminal ──────────────────────────────────────────────────────────────
  terminalStart: (opts) => ipcRenderer.invoke('terminal-start', opts),
  terminalInput: (sessionId, data) => ipcRenderer.invoke('terminal-input', { sessionId, data }),
  terminalResize: (sessionId, cols, rows) => ipcRenderer.invoke('terminal-resize', { sessionId, cols, rows }),
  terminalStop: (sessionId) => ipcRenderer.invoke('terminal-stop', { sessionId }),
  terminalOnData: (cb) => {
    const listener = (_event, sessionId, data) => cb(sessionId, data);
    ipcRenderer.on('terminal-data', listener);
    return () => ipcRenderer.removeListener('terminal-data', listener);
  },
  terminalOnExit: (cb) => {
    const listener = (_event, sessionId, code) => cb(sessionId, code);
    ipcRenderer.on('terminal-exit', listener);
    return () => ipcRenderer.removeListener('terminal-exit', listener);
  },
  // Agent access (MCP channel)
  mcpGetAccess: () => ipcRenderer.invoke('mcp-get-access'),
  mcpSetAccess: (enabled) => ipcRenderer.invoke('mcp-set-access', { enabled }),
  mcpOnRequest: (cb) => {
    const listener = (_event, req) => cb(req);
    ipcRenderer.on('mcp:request', listener);
    return () => ipcRenderer.removeListener('mcp:request', listener);
  },
  mcpRespond: (reqId, result, error) => ipcRenderer.send('mcp:response', { reqId, result, error }),
  mcpOnState: (cb) => {
    const listener = (_event, s) => cb(s);
    ipcRenderer.on('mcp:state', listener);
    return () => ipcRenderer.removeListener('mcp:state', listener);
  },
  // Help > What's New
  onShowWhatsNew: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('app:show-whats-new', listener);
    return () => ipcRenderer.removeListener('app:show-whats-new', listener);
  },
  // Close guard: main process notifies renderer before closing the window.
  onWillClose: (cb) => ipcRenderer.on('app:will-close', () => cb()),
  askingBeforeClose: () => ipcRenderer.send('app:close-asking'),
  respondClose: (confirmed) => ipcRenderer.send('app:close-response', { confirmed }),
});
