const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('folderForge', {
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  scanFolder: (path) => ipcRenderer.invoke('scan-folder', path),
  computePlan: (payload) => ipcRenderer.invoke('compute-plan', payload),
  executePlan: (payload) => ipcRenderer.invoke('execute-plan', payload),
  undoLast: () => ipcRenderer.invoke('undo-last'),
  hasUndo: () => ipcRenderer.invoke('has-undo'),
  getVersion: () => ipcRenderer.invoke('get-version'),
  onMenuAction: (callback) => ipcRenderer.on('menu-action', (_, action) => callback(action))
});
