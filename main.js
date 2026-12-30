const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs');

let splashWindow = null;
let mainWindow = null;

function createSplash() {
  splashWindow = new BrowserWindow({
    width: 420, height: 280,
    frame: false, transparent: true, alwaysOnTop: true,
    resizable: false, skipTaskbar: true, center: true,
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: { contextIsolation: true }
  });
  splashWindow.loadFile('splash.html');
  splashWindow.on('closed', () => { splashWindow = null; });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280, height: 800,
    title: 'FolderForge',
    icon: path.join(__dirname, 'icon.ico'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWindow.loadFile('index.html');
  mainWindow.once('ready-to-show', () => {
    setTimeout(() => {
      if (splashWindow) splashWindow.close();
      mainWindow.show();
    }, 1400);
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    { label: 'File', submenu: [
      { label: 'Scan a folder...', accelerator: 'CmdOrCtrl+O', click: () => mainWindow?.webContents.send('menu-action', 'scan-folder') },
      { type: 'separator' },
      { label: 'Reset to demo', click: () => mainWindow?.webContents.send('menu-action', 'reset') },
      { type: 'separator' },
      isMac ? { role: 'close' } : { role: 'quit' }
    ]},
    { label: 'Edit', submenu: [
      { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }
    ]},
    { label: 'View', submenu: [
      { role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
      { type: 'separator' }, { role: 'togglefullscreen' }
    ]},
    { label: 'Help', submenu: [
      { label: 'About FolderForge', click: () => {
        dialog.showMessageBox(mainWindow, {
          type: 'info', title: 'About FolderForge',
          message: 'FolderForge',
          detail: `Version ${app.getVersion()}\n\nA visual file organization planner.\n\nBuilt with Electron.\n© ${new Date().getFullYear()}`,
          icon: path.join(__dirname, 'icon.ico'),
          buttons: ['OK']
        });
      }}
    ]}
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ===== Folder picker =====
ipcMain.handle('pick-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: 'Choose a folder to scan'
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

// ===== Folder scan =====
ipcMain.handle('scan-folder', async (event, folderPath) => {
  function readDir(dir, depth = 0) {
    if (depth > 4) return null;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const children = [];
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          children.push({
            id: 'real_' + Math.random().toString(36).slice(2, 11),
            name: entry.name, type: 'folder', realPath: fullPath,
            children: readDir(fullPath, depth + 1) || []
          });
        } else if (entry.isFile()) {
          children.push({
            id: 'real_' + Math.random().toString(36).slice(2, 11),
            name: entry.name, type: 'file', realPath: fullPath
          });
        }
      }
      return children;
    } catch { return []; }
  }
  const name = path.basename(folderPath);
  return {
    id: 'root', name: name + ' (real)', type: 'folder',
    realPath: folderPath, children: readDir(folderPath, 0) || []
  };
});

// ===== Plan computation =====
// Walks the planned tree and figures out what operations are needed
ipcMain.handle('compute-plan', async (event, payload) => {
  const { tree, rootPath } = payload;
  const ops = []; // {type: 'mkdir'|'move'|'rename', from?, to, name?}
  const conflicts = [];

  function planNode(node, parentPath) {
    if (node.type === 'folder' && node.id !== 'root') {
      const targetPath = path.join(parentPath, node.name);
      // If folder doesn't exist on disk, we need to create it
      if (!node.realPath) {
        ops.push({ type: 'mkdir', to: targetPath, name: node.name });
      } else if (path.normalize(node.realPath) !== path.normalize(targetPath)) {
        // Folder exists but moved/renamed
        ops.push({ type: 'move', from: node.realPath, to: targetPath, name: node.name, isFolder: true });
      }
      // Recurse into children using the new parent path
      if (node.children) {
        for (const child of node.children) planNode(child, targetPath);
      }
    } else if (node.type === 'file') {
      const targetPath = path.join(parentPath, node.name);
      if (node.realPath && path.normalize(node.realPath) !== path.normalize(targetPath)) {
        // File needs to move
        if (fs.existsSync(targetPath)) {
          conflicts.push({ from: node.realPath, to: targetPath, reason: 'A file already exists at the target' });
        } else {
          ops.push({ type: 'move', from: node.realPath, to: targetPath, name: node.name, isFolder: false });
        }
      }
      // Files without realPath are "new" placeholder files — we ignore them (we don't create empty files)
    } else if (node.id === 'root' && node.children) {
      // Root: descend with rootPath as parent
      for (const child of node.children) planNode(child, rootPath);
    }
  }

  planNode(tree, rootPath);
  return { ops, conflicts };
});

// ===== Plan execution =====
ipcMain.handle('execute-plan', async (event, payload) => {
  const { ops, mode } = payload; // mode: 'move' | 'copy'
  const log = []; // For undo
  const errors = [];
  let succeeded = 0;

  // Sort: mkdir first, then file/folder operations from shallowest to deepest path
  const mkdirs = ops.filter(o => o.type === 'mkdir').sort((a, b) => a.to.length - b.to.length);
  const moves = ops.filter(o => o.type === 'move');

  // Step 1: Create all needed folders
  for (const op of mkdirs) {
    try {
      if (!fs.existsSync(op.to)) {
        fs.mkdirSync(op.to, { recursive: true });
        log.push({ action: 'created-folder', path: op.to });
        succeeded++;
      }
    } catch (err) {
      errors.push({ op, error: err.message });
    }
  }

  // Step 2: Move/copy files. Process files first, folders last (in case folder structure depends on order)
  const fileMoves = moves.filter(o => !o.isFolder);
  const folderMoves = moves.filter(o => o.isFolder);

  for (const op of fileMoves) {
    try {
      // Make sure target dir exists
      const targetDir = path.dirname(op.to);
      if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

      if (mode === 'copy') {
        fs.copyFileSync(op.from, op.to);
        log.push({ action: 'copied', from: op.from, to: op.to });
      } else {
        fs.renameSync(op.from, op.to);
        log.push({ action: 'moved', from: op.from, to: op.to });
      }
      succeeded++;
    } catch (err) {
      // Rename across drives can fail; fall back to copy+delete for move
      if (mode === 'move' && err.code === 'EXDEV') {
        try {
          fs.copyFileSync(op.from, op.to);
          fs.unlinkSync(op.from);
          log.push({ action: 'moved', from: op.from, to: op.to });
          succeeded++;
        } catch (err2) { errors.push({ op, error: err2.message }); }
      } else {
        errors.push({ op, error: err.message });
      }
    }
  }

  for (const op of folderMoves) {
    try {
      if (mode === 'copy') {
        copyFolderRecursive(op.from, op.to);
        log.push({ action: 'copied-folder', from: op.from, to: op.to });
      } else {
        fs.renameSync(op.from, op.to);
        log.push({ action: 'moved', from: op.from, to: op.to });
      }
      succeeded++;
    } catch (err) {
      errors.push({ op, error: err.message });
    }
  }

  // Save the log file
  if (log.length > 0) {
    try {
      const logsDir = path.join(app.getPath('userData'), 'undo-logs');
      if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
      const logFile = path.join(logsDir, 'last-operation.json');
      fs.writeFileSync(logFile, JSON.stringify({
        timestamp: new Date().toISOString(),
        mode,
        log
      }, null, 2));
    } catch (err) {
      console.error('Failed to save undo log:', err);
    }
  }

  return { succeeded, errors, total: ops.length };
});

function copyFolderRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyFolderRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

// ===== Undo last operation =====
ipcMain.handle('undo-last', async () => {
  const logFile = path.join(app.getPath('userData'), 'undo-logs', 'last-operation.json');
  if (!fs.existsSync(logFile)) return { success: false, message: 'No operation to undo' };

  let logData;
  try { logData = JSON.parse(fs.readFileSync(logFile, 'utf8')); }
  catch { return { success: false, message: 'Could not read undo log' }; }

  const { log, mode } = logData;
  const errors = [];
  let undone = 0;

  // Undo in reverse order
  for (let i = log.length - 1; i >= 0; i--) {
    const entry = log[i];
    try {
      if (entry.action === 'moved') {
        // Reverse the move
        if (fs.existsSync(entry.to) && !fs.existsSync(entry.from)) {
          fs.renameSync(entry.to, entry.from);
          undone++;
        }
      } else if (entry.action === 'copied') {
        // Delete the copy
        if (fs.existsSync(entry.to)) {
          fs.unlinkSync(entry.to);
          undone++;
        }
      } else if (entry.action === 'copied-folder') {
        if (fs.existsSync(entry.to)) {
          fs.rmSync(entry.to, { recursive: true, force: true });
          undone++;
        }
      } else if (entry.action === 'created-folder') {
        // Only delete if empty (safety)
        if (fs.existsSync(entry.path)) {
          const contents = fs.readdirSync(entry.path);
          if (contents.length === 0) {
            fs.rmdirSync(entry.path);
            undone++;
          }
        }
      }
    } catch (err) {
      errors.push({ entry, error: err.message });
    }
  }

  // Delete log after successful undo
  try { fs.unlinkSync(logFile); } catch {}

  return { success: true, undone, errors: errors.length, total: log.length };
});

ipcMain.handle('has-undo', () => {
  const logFile = path.join(app.getPath('userData'), 'undo-logs', 'last-operation.json');
  return fs.existsSync(logFile);
});

ipcMain.handle('get-version', () => app.getVersion());

app.whenReady().then(() => {
  createSplash();
  createMainWindow();
  buildMenu();
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
