const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  openFolder: (startPath) => ipcRenderer.invoke('dialog:openFolder', startPath || null),
  listRoot: (rootPath) => ipcRenderer.invoke('fs:listRoot', rootPath),
  listMedia: (dirPath, size) => ipcRenderer.invoke('fs:listMedia', dirPath, size),
  setFileOrder: (dirPath, names) => ipcRenderer.invoke('fs:setFileOrder', dirPath, names),
  checkThumbs: (dirPath, thumbSize, list) => ipcRenderer.invoke('fs:checkThumbs', dirPath, thumbSize, list),
  saveThumb: (dirPath, name, base64, thumbSize, meta) =>
    ipcRenderer.invoke('fs:saveThumb', dirPath, name, base64, thumbSize, meta),
  videoThumb: (dirPath, name, thumbSize, meta) =>
    ipcRenderer.invoke('fs:videoThumb', dirPath, name, thumbSize, meta),
  ensurePlayable: (filePath, id) => ipcRenderer.invoke('fs:ensurePlayable', filePath, id),
  onConvertProgress: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('convert:progress', handler);
    return () => ipcRenderer.removeListener('convert:progress', handler);
  },
  cancelConvert: id => ipcRenderer.invoke('convert:cancel', id),
  optimizeFolder: (dirPath) => ipcRenderer.invoke('optimize:folder', dirPath),
  cancelOptimize: () => ipcRenderer.invoke('optimize:cancel'),
  onOptimizeProgress: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('optimize:progress', handler);
    return () => ipcRenderer.removeListener('optimize:progress', handler);
  },
  deleteMedia: (dirPath, item) => ipcRenderer.invoke('fs:deleteMedia', dirPath, item),
  gbzMerge: (dirPath, items, keepOriginals) => ipcRenderer.invoke('gbz:merge', dirPath, items, keepOriginals),
  gbzExtract: (dirPath, item) => ipcRenderer.invoke('gbz:extract', dirPath, item),
  gbzList: (gbzPath) => ipcRenderer.invoke('gbz:list', gbzPath),
  gbzExtractEntry: (gbzPath, entryName) => ipcRenderer.invoke('gbz:extractEntry', gbzPath, entryName),
  gbzThumb: (dirPath, name, thumbSize, meta) => ipcRenderer.invoke('gbz:thumb', dirPath, name, thumbSize, meta),
  moveMedia: (srcDir, dstDir, item) => ipcRenderer.invoke('fs:moveMedia', srcDir, dstDir, item),
  clearThumbs: (dirPath) => ipcRenderer.invoke('fs:clearThumbs', dirPath),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSetting: (key, value) => ipcRenderer.invoke('settings:set', key, value),
  quit: () => ipcRenderer.invoke('app:quit'),
  startCapture: (dir) => ipcRenderer.invoke('capture:start', dir),
  startViewerCapture: (dir, rect) => ipcRenderer.invoke('capture:startViewer', dir, rect),
  getCaptureScreenshot: () => ipcRenderer.invoke('capture:getScreenshot'),
  confirmCapture: (rect) => ipcRenderer.invoke('capture:confirm', rect),
  cancelCapture: () => ipcRenderer.invoke('capture:cancel'),
  onCaptureSaved: (cb) => {
    const handler = (_e, result) => cb(result);
    ipcRenderer.on('capture:saved', handler);
    return () => ipcRenderer.removeListener('capture:saved', handler);
  },
  getWindowState: () => ipcRenderer.invoke('window:getState'),
  toggleFullscreen: () => ipcRenderer.invoke('window:toggleFullscreen'),
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  getUiZoom: () => ipcRenderer.invoke('ui:getZoom'),
  setUiZoom: (value) => ipcRenderer.invoke('ui:setZoom', value),
  onWindowStateChanged: (cb) => {
    const handler = (_e, state) => cb(state);
    ipcRenderer.on('window:stateChanged', handler);
    return () => ipcRenderer.removeListener('window:stateChanged', handler);
  },
});
