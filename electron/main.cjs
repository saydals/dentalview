// Dental Viewer — Electron 메인 프로세스
const { app, BrowserWindow, dialog, ipcMain, protocol } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const { createReadStream, readFileSync } = require('fs');
const { spawn } = require('child_process');

// ffmpeg-static 바이너리 경로 (asar 내부에서는 app.asar.unpacked 로 치환해 실제 파일 실행)
function ffmpegPath() {
  try {
    const p = require('ffmpeg-static');
    if (!p) return null;
    return app.isPackaged ? p.replace('app.asar', 'app.asar.unpacked') : p;
  } catch { return null; }
}

const THUMB_DIR = '.dv_thumbs';
const INDEX_NAME = 'index.json';
const IMG_EXTS = ['.jpg', '.jpeg'];
const VID_EXTS = ['.mp4', '.avi', '.wmv', '.flv', '.mov', '.mkv'];
// Chromium 이 자체 디코딩 가능한 확장자만 렌더러에서 처리하고, 나머지는 ffmpeg 로 위임
const BROWSER_VID_EXTS = ['.mp4', '.mov'];
const MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.mp4': 'video/mp4', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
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

const runFfmpeg = (args) =>
  new Promise((resolve, reject) => {
    const bin = ffmpegPath();
    if (!bin) { reject(new Error('ffmpeg unavailable')); return; }
    const proc = spawn(bin, args, { windowsHide: true });
    let err = '';
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}: ${err.slice(-500)}`))));
  });

// 동영상 썸네일을 ffmpeg 로 추출해 .dv_thumbs 에 저장하고 media:// URL 반환
async function videoThumb(dirPath, name, thumbSize, meta) {
  const src = path.join(dirPath, name);
  const td = path.join(dirPath, THUMB_DIR);
  await fs.mkdir(td, { recursive: true });
  const out = path.join(td, name + '.jpg');
  const tmp = out + '.tmp.jpg';
  const args = toVideoThumbArgs(src, tmp, thumbSize);
  await runFfmpeg(args);
  const st = await fs.stat(tmp).catch(() => null);
  if (!st || st.size === 0) throw new Error('ffmpeg thumb empty');
  await fs.rename(tmp, out).catch(async () => { await fs.copyFile(tmp, out); await fs.rm(tmp, { force: true }).catch(() => {}); });
  const idx = (await readThumbIndex(dirPath)) || { version: 1, size: thumbSize, items: {} };
  if (idx.size !== thumbSize) { idx.version = 1; idx.size = thumbSize; idx.items = {}; }
  idx.items[name] = meta;
  await writeThumbIndex(dirPath, idx);
  return mediaUrl(out);
}

function toVideoThumbArgs(src, out, thumbSize) {
  const box = Math.max(16, Math.floor(thumbSize) || 170);
  return ['-y', '-ss', '1', '-i', src, '-frames:v', '1', '-update', '1',
    '-vf', `scale=${box}:${box}:force_original_aspect_ratio=decrease`, '-q:v', '3', out];
}

// Chromium 이 재생 못 하는 포맷을 MP4(H.264/AAC)로 변환해 .dv_playable 캐시에 저장
const inFlight = new Map();
async function ensurePlayable(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (BROWSER_VID_EXTS.includes(ext)) return mediaUrl(filePath);
  if (inFlight.has(filePath)) return inFlight.get(filePath);
  const p = (async () => {
    const dir = path.dirname(filePath);
    const cacheDir = path.join(dir, '.dv_playable');
    await fs.mkdir(cacheDir, { recursive: true });
    const base = path.basename(filePath).replace(/\.[^.]+$/, '');
    const out = path.join(cacheDir, base + '.mp4');
    const st = await fs.stat(out).catch(() => null);
    const srcSt = await fs.stat(filePath).catch(() => null);
    if (st && srcSt && st.mtimeMs >= srcSt.mtimeMs && st.size > 0) return mediaUrl(out);
    const tmp = out + '.tmp.mp4';
    await runFfmpeg(['-y', '-i', filePath, '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart', tmp]);
    const tst = await fs.stat(tmp).catch(() => null);
    if (!tst || tst.size === 0) throw new Error('transcode empty');
    await fs.rename(tmp, out).catch(async () => { await fs.copyFile(tmp, out); await fs.rm(tmp, { force: true }).catch(() => {}); });
    return mediaUrl(out);
  })();
  inFlight.set(filePath, p);
  try { return await p; } finally { inFlight.delete(filePath); }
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
  await fs.rm(path.join(dirPath, '.dv_playable', name.replace(/\.[^.]+$/, '') + '.mp4'), { force: true });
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
    // 실행 시 항상 전체화면으로 시작 (우상단 버튼으로 창모드 전환 가능)
    fullscreen: true,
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
  ipcMain.handle('fs:videoThumb', async (_e, dirPath, name, thumbSize, meta) =>
    videoThumb(dirPath, name, thumbSize, meta));
  ipcMain.handle('fs:ensurePlayable', async (_e, filePath) => ensurePlayable(filePath));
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
  // 창 전체화면 토글 (우상단 네모 버튼용)
  const sendWindowState = (win) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send('window:stateChanged', { fullscreen: win.isFullScreen() });
  };
  ipcMain.handle('window:getState', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    return { fullscreen: !!win && win.isFullScreen() };
  });
  ipcMain.handle('window:toggleFullscreen', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return { fullscreen: false };
    win.setFullScreen(!win.isFullScreen());
    const state = { fullscreen: win.isFullScreen() };
    sendWindowState(win);
    return state;
  });

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
