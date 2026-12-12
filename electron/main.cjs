// Dental Viewer — Electron 메인 프로세스
const { app, BrowserWindow, dialog, ipcMain, protocol } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const { createReadStream, readFileSync } = require('fs');

const THUMB_DIR = '.dv_thumbs';
const INDEX_NAME = 'index.json';
const IMG_EXTS = ['.jpg', '.jpeg'];
const VID_EXTS = ['.mp4', '.avi', '.wmv'];
const MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.mp4': 'video/mp4', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv',
};

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function readSettings() {
  try { return JSON.parse(readFileSync(settingsFile(), 'utf8')); } catch { return {}; }
}
let saveQueue = Promise.resolve();
function writeSettings(obj) {
  saveQueue = saveQueue.then(async () => {
    try {
      const f = settingsFile();
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, JSON.stringify(obj, null, 2), 'utf8');
    } catch (e) { console.error('settings write failed', e); }
  });
  return saveQueue;
}

function classify(name) {
  if (!name || name.startsWith('.')) return null;
  const ext = path.extname(name).toLowerCase();
  if (IMG_EXTS.includes(ext)) return 'image';
  if (VID_EXTS.includes(ext)) return 'video';
  return null;
}
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const byName = (a, b) => collator.compare(a, b);
const mediaUrl = (p) => 'media://file/' + encodeURIComponent(p);
function decodePath(p) { try { return decodeURIComponent(p); } catch { return p; } }

function fileResponse(filePath, req) {
  return new Promise((resolve) => {
    fs.stat(filePath).then((st) => {
      const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
      // media:// 는 페이지(file:// / http://localhost:5173)와 cross-origin 이므로
      // 캔버스 taint 를 막기 위해 CORS 허용 헤더를 반드시 붙인다 (crossOrigin='anonymous' 로딩용).
      const cors = { 'Access-Control-Allow-Origin': '*' };
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '');
      if (m && (m[1] !== '' || m[2] !== '')) {
        let start = m[1] === '' ? 0 : parseInt(m[1], 10);
        let end = m[2] === '' ? st.size - 1 : parseInt(m[2], 10);
        if (Number.isNaN(start)) start = 0;
        if (Number.isNaN(end) || end >= st.size) end = st.size - 1;
        if (start > end || st.size === 0) {
          resolve(new Response(null, { status: 416, headers: { ...cors, 'Content-Range': `bytes */${st.size}` } }));
          return;
        }
        resolve(new Response(createReadStream(filePath, { start, end }), {
          status: 206,
          headers: { 'Content-Type': type, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', ...cors },
        }));
      } else {
        resolve(new Response(createReadStream(filePath), {
          status: 200,
          headers: { 'Content-Type': type, 'Content-Length': String(st.size), 'Accept-Ranges': 'bytes', ...cors },
        }));
      }
    }).catch(() => resolve(new Response(null, { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } })));
  });
}

async function listRoot(rootPath) {
  const entries = await fs.readdir(rootPath, { withFileTypes: true });
  const subs = [];
  let rootHasMedia = false;
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!e.name.startsWith('.')) subs.push({ id: e.name, name: e.name, path: path.join(rootPath, e.name) });
    } else if (classify(e.name)) rootHasMedia = true;
  }
  subs.sort((a, b) => byName(a.name, b.name));
  if (rootHasMedia || subs.length === 0) {
    subs.unshift({ id: '.', name: `${path.basename(rootPath)} (현재 폴더)`, path: rootPath, isRoot: true });
  }
  return subs;
}

async function listMediaIn(dirPath) {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const kind = classify(e.name);
    if (!kind) continue;
    const abs = path.join(dirPath, e.name);
    let st = null;
    try { st = await fs.stat(abs); } catch { /* skip */ }
    if (!st) continue;
    out.push({ name: e.name, kind, path: abs, size: st.size, mod: Math.floor(st.mtimeMs), thumbPath: path.join(dirPath, THUMB_DIR, e.name + '.jpg') });
  }
  out.sort((a, b) => byName(a.name, b.name));
  return out;
}

async function readThumbIndex(dirPath) {
  try {
    const j = JSON.parse(await fs.readFile(path.join(dirPath, THUMB_DIR, INDEX_NAME), 'utf8'));
    if (j && j.version === 1 && j.items) return j;
  } catch { /* none */ }
  return null;
}
const writeThumbIndex = (dirPath, idx) =>
  fs.writeFile(path.join(dirPath, THUMB_DIR, INDEX_NAME), JSON.stringify(idx), 'utf8').catch(() => {});

async function checkThumb(dirPath, thumbSize, list) {
  const idx = await readThumbIndex(dirPath);
  const sameOpt = !!idx && idx.size === thumbSize;
  const ready = {};
  if (sameOpt) {
    for (const m of list) {
      const it = idx.items[m.name];
      if (it && it.size === m.size && it.mod === m.mod) {
        try { if ((await fs.stat(m.thumbPath)).size > 0) ready[m.name] = mediaUrl(m.thumbPath); } catch { /* regenerate */ }
      }
    }
  }
  return { ready, sameOpt };
}

async function saveThumb(dirPath, name, buffer, thumbSize, meta) {
  const td = path.join(dirPath, THUMB_DIR);
  await fs.mkdir(td, { recursive: true });
  await fs.writeFile(path.join(td, name + '.jpg'), buffer);
  const idx = (await readThumbIndex(dirPath)) || { version: 1, size: thumbSize, items: {} };
  if (idx.size !== thumbSize) { idx.version = 1; idx.size = thumbSize; idx.items = {}; }
  idx.items[name] = meta;
  await writeThumbIndex(dirPath, idx);
  return mediaUrl(path.join(td, name + '.jpg'));
}

async function deleteMediaIn(dirPath, name) {
  await fs.rm(path.join(dirPath, name), { force: true });
  await fs.rm(path.join(dirPath, THUMB_DIR, name + '.jpg'), { force: true });
  const idx = await readThumbIndex(dirPath);
  if (idx && idx.items[name]) { delete idx.items[name]; await writeThumbIndex(dirPath, idx); }
}

async function moveMedia(srcDir, dstDir, name) {
  if (srcDir === dstDir) return;
  await fs.mkdir(dstDir, { recursive: true });
  await fs.copyFile(path.join(srcDir, name), path.join(dstDir, name));
  await fs.rm(path.join(srcDir, name), { force: true });
  await fs.rm(path.join(srcDir, THUMB_DIR, name + '.jpg'), { force: true });
  const idx = await readThumbIndex(srcDir);
  if (idx && idx.items[name]) {
    const meta = idx.items[name];
    delete idx.items[name];
    await writeThumbIndex(srcDir, idx);
    const didx = (await readThumbIndex(dstDir)) || { version: 1, size: idx.size, items: {} };
    didx.items[name] = meta;
    await fs.mkdir(path.join(dstDir, THUMB_DIR), { recursive: true }).catch(() => {});
    await writeThumbIndex(dstDir, didx);
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 900, minHeight: 600,
    title: 'Dental Viewer', autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false,
    },
  });
  if (process.env.VITE_DEV_SERVER_URL) win.loadURL(process.env.VITE_DEV_SERVER_URL);
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  return win;
}

// media:// 스킴을 privileged 로 등록해야 BrowserWindow 에서 하위 리소스로 로딩할 수 있다.
// (registerSchemesAsPrivileged 는 app 'ready' 전에 호출해야 적용된다)
protocol.registerSchemesAsPrivileged([
  { scheme: 'media', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

app.whenReady().then(() => {
  protocol.handle('media', (req) => {
    const u = new URL(req.url);
    return fileResponse(decodePath(u.pathname.replace(/^\//, '')), req);
  });

  ipcMain.handle('dialog:openFolder', async (_e, startPath) => {
    const res = await dialog.showOpenDialog({ properties: ['openDirectory'], defaultPath: startPath || undefined });
    if (res.canceled || !res.filePaths[0]) return null;
    const rootPath = res.filePaths[0];
    return { rootPath, rootName: path.basename(rootPath), folders: await listRoot(rootPath) };
  });
  ipcMain.handle('fs:listRoot', async (_e, rootPath) =>
    rootPath ? { rootPath, rootName: path.basename(rootPath), folders: await listRoot(rootPath) } : null);
  ipcMain.handle('fs:listMedia', async (_e, dirPath) => listMediaIn(dirPath));
  ipcMain.handle('fs:checkThumbs', async (_e, dirPath, thumbSize, list) => checkThumb(dirPath, thumbSize, list));
  ipcMain.handle('fs:saveThumb', async (_e, dirPath, name, base64, thumbSize, meta) =>
    saveThumb(dirPath, name, Buffer.from(base64, 'base64'), thumbSize, meta));
  ipcMain.handle('fs:deleteMedia', async (_e, dirPath, name) => { await deleteMediaIn(dirPath, name); return true; });
  ipcMain.handle('fs:moveMedia', async (_e, srcDir, dstDir, name) => { await moveMedia(srcDir, dstDir, name); return true; });
  ipcMain.handle('fs:clearThumbs', async (_e, dirPath) => {
    await fs.rm(path.join(dirPath, THUMB_DIR), { recursive: true, force: true }).catch(() => {});
    return true;
  });
  ipcMain.handle('settings:get', async () => readSettings());
  ipcMain.handle('settings:set', async (_e, key, value) => {
    const s = readSettings(); s[key] = value; await writeSettings(s); return true;
  });
  ipcMain.handle('app:quit', () => app.quit());

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
