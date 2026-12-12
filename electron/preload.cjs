const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  openFolder: (startPath) => ipcRenderer.invoke('dialog:openFolder', startPath || null),
  listRoot: (rootPath) => ipcRenderer.invoke('fs:listRoot', rootPath),
  listMedia: (dirPath) => ipcRenderer.invoke('fs:listMedia', dirPath),
  checkThumbs: (dirPath, thumbSize, list) => ipcRenderer.invoke('fs:checkThumbs', dirPath, thumbSize, list),
  saveThumb: (dirPath, name, base64, thumbSize, meta) =>
    ipcRenderer.invoke('fs:saveThumb', dirPath, name, base64, thumbSize, meta),
  videoThumb: (dirPath, name, thumbSize, meta) =>
    ipcRenderer.invoke('fs:videoThumb', dirPath, name, thumbSize, meta),
  ensurePlayable: (filePath) => ipcRenderer.invoke('fs:ensurePlayable', filePath),
  deleteMedia: (dirPath, name) => ipcRenderer.invoke('fs:deleteMedia', dirPath, name),
  moveMedia: (srcDir, dstDir, name) => ipcRenderer.invoke('fs:moveMedia', srcDir, dstDir, name),
  clearThumbs: (dirPath) => ipcRenderer.invoke('fs:clearThumbs', dirPath),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSetting: (key, value) => ipcRenderer.invoke('settings:set', key, value),
  quit: () => ipcRenderer.invoke('app:quit'),
  getWindowState: () => ipcRenderer.invoke('window:getState'),
  toggleFullscreen: () => ipcRenderer.invoke('window:toggleFullscreen'),
  onWindowStateChanged: (cb) => {
    const handler = (_e, state) => cb(state);
    ipcRenderer.on('window:stateChanged', handler);
    return () => ipcRenderer.removeListener('window:stateChanged', handler);
  },
});
