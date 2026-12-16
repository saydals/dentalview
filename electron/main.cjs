// Dental Viewer — Electron 메인 프로세스
const { app, BrowserWindow, dialog, ipcMain, protocol, screen, desktopCapturer } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const { createReadStream, readFileSync } = require('fs');
const { spawn } = require('child_process');
const JSZip = require('jszip');
const crypto = require('crypto');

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
const ORDER_NAME = '.dv_order.json';
const IMG_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif'];
const VID_EXTS = ['.mp4', '.avi', '.wmv', '.flv', '.mov', '.mkv'];
const GBZ_EXT = '.gbz';
// Chromium 이 자체 디코딩 가능한 확장자만 렌더러에서 처리하고, 나머지는 ffmpeg 로 위임
const BROWSER_VID_EXTS = ['.mp4', '.mov'];
const MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
};

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function readSettings() {
  try { return JSON.parse(readFileSync(settingsFile(), 'utf8')); } catch { return {}; }
}
let saveQueue = Promise.resolve();
function updateSettings(changes) {
  saveQueue = saveQueue.then(async () => {
    try {
      const obj = { ...readSettings(), ...changes };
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
  if (ext === GBZ_EXT) return 'gbz';
  return null;
}
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const byName = (a, b) => collator.compare(a, b);
const mediaUrl = (p) => 'media://file/' + encodeURIComponent(p);
// 썸네일 URL: 원본 메타와 썸네일 크기를 버전으로 붙여 브라우저 캐시가 안전하게 재사용하게 한다.
// 초기화(clearThumbs) 후에는 폴더별 세대 번호가 올라가 URL이 바뀌므로,
// immutable 캐시에 남은 옛 이미지가 새 썸네일 대신 표시되지 않는다.
const thumbGenByDir = new Map();
function thumbGenFor(p) {
  const dir = path.dirname(path.dirname(path.dirname(p)));
  return thumbGenByDir.get(dir) || 0;
}
const thumbUrlFor = (p, meta, thumbSize) =>
  mediaUrl(p) + '?v=' + encodeURIComponent(`${meta ? meta.mod || 0 : 0}-${meta ? meta.size || 0 : 0}-${thumbSizeDirName(thumbSize)}-g${thumbGenFor(p)}`);
function decodePath(p) { try { return decodeURIComponent(p); } catch { return p; } }

function fileResponse(filePath, req) {
  return new Promise((resolve) => {
    fs.stat(filePath).then((st) => {
      const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
      // Node Readable을 Response에 직접 넘기면 렌더러가 요청을 먼저 취소할 때
      // undici가 'ReadableStream is already closed' 예외를 메인 프로세스에 던진다.
      // 스트림 오류를 삼키고, 요청이 이미 닫힌 경우에도 안전하게 종료되도록 감싼다.
      const wrapStream = (stream) =>
        new ReadableStream({
          start(controller) {
            stream.on('data', (chunk) => {
              try { controller.enqueue(chunk); } catch { stream.destroy(); }
            });
            stream.on('end', () => { try { controller.close(); } catch { /* already closed */ } });
            stream.on('error', () => { try { controller.close(); } catch { /* already closed */ } });
          },
          cancel() { try { stream.destroy(); } catch { /* 무시 */ } },
        });
      // media:// 는 페이지(file:// / http://localhost:5173)와 cross-origin 이므로
      // 캔버스 taint 를 막기 위해 CORS 허용 헤더를 반드시 붙인다 (crossOrigin='anonymous' 로딩용).
      const cors = { 'Access-Control-Allow-Origin': '*' };
      // 썸네일(.dv_thumbs) 응답만 장기 캐시한다 (원본/동영상 파일은 매번 새로 읽는다)
      const isThumb = filePath.split(/[\\/]/).includes(THUMB_DIR);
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
        resolve(new Response(wrapStream(createReadStream(filePath, { start, end })), {
          status: 206,
          headers: { 'Content-Type': type, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes', ...cors, ...(isThumb ? { 'Cache-Control': 'public, max-age=31536000, immutable' } : {}) },
        }));
      } else {
        resolve(new Response(wrapStream(createReadStream(filePath)), {
          status: 200,
          headers: { 'Content-Type': type, 'Content-Length': String(st.size), 'Accept-Ranges': 'bytes', ...cors, ...(isThumb ? { 'Cache-Control': 'public, max-age=31536000, immutable' } : {}) },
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

// ===== 파일 정렬 순서 (.dv_order.json) =====
// 저장 순서가 유효하면 그 순서를, 없거나 손상됐으면 이름순을 쓴다.
// 손상된 경우 파일은 덮어쓰지 않고, 이름순으로 표시만 한다 (다음에 정렬 변경 시 덮어씀).
async function readFileOrder(dirPath) {
  try {
    const j = JSON.parse(await fs.readFile(path.join(dirPath, ORDER_NAME), 'utf8'));
    if (j && j.version === 1 && Array.isArray(j.order) && j.order.every((n) => typeof n === 'string')) return j.order;
  } catch { /* 없음/손상 */ }
  return null;
}
const writeFileOrder = (dirPath, order) =>
  fs.writeFile(path.join(dirPath, ORDER_NAME), JSON.stringify({ version: 1, order }, null, 2), 'utf8').catch(() => {});

// 자동 마이그레이션: 기존 전역 설정 thumbSize(예: 240)를 1회만 읽어 캐시 크기 목록에 편입한다
let thumbSizesCache = null;
function thumbSizeDirName(thumbSize) {
  const n = Math.max(16, Math.floor(Number(thumbSize) || 170));
  return String(n);
}
function loadThumbSizes() {
  if (thumbSizesCache) return thumbSizesCache;
  const set = new Set();
  try {
    const s = readSettings();
    if (typeof s.thumbSize === 'number' && s.thumbSize > 0) set.add(String(Math.floor(s.thumbSize)));
  } catch { /* 무시 */ }
  thumbSizesCache = set;
  return set;
}
function thumbCacheDir(dirPath, thumbSize) {
  const key = thumbSizeDirName(thumbSize);
  loadThumbSizes().add(key);
  return path.join(dirPath, THUMB_DIR, key);
}
function legacyThumbPath(dirPath, name) {
  return path.join(dirPath, THUMB_DIR, name + '.jpg');
}
function thumbPathFor(dirPath, name, thumbSize) {
  return path.join(thumbCacheDir(dirPath, thumbSize), name + '.jpg');
}
// 동영상 썸네일 생성: 호출 시점의 세대를 캡처하고, 폴더 락 안에서 다시 검증한다.
// 초기화보다 먼저 들어온 작업이 삭제 이후에 도착하면 세대가 달라 폐기한다.
async function videoThumb(dirPath, name, thumbSize, meta) {
  const gen = thumbGenByDir.get(dirPath) || 0;
  return withThumbDirLock(dirPath, async () => {
    if ((thumbGenByDir.get(dirPath) || 0) !== gen) throw new Error('thumb generation changed');
    return videoThumbLocked(dirPath, name, thumbSize, meta);
  });
}

async function gbzThumb(dirPath, name, thumbSize, meta) {
  const gen = thumbGenByDir.get(dirPath) || 0;
  return withThumbDirLock(dirPath, async () => {
    if ((thumbGenByDir.get(dirPath) || 0) !== gen) throw new Error('thumb generation changed');
    return gbzThumbLocked(dirPath, name, thumbSize, meta);
  });
}

async function saveThumb(dirPath, name, buffer, thumbSize, meta) {
  const gen = thumbGenByDir.get(dirPath) || 0;
  return withThumbDirLock(dirPath, async () => {
    if ((thumbGenByDir.get(dirPath) || 0) !== gen) throw new Error('thumb generation changed');
    return saveThumbLocked(dirPath, name, buffer, thumbSize, meta);
  });
}

// 썸네일 인덱스를 크기별로 원자적으로 저장한다 (동시 쓰기 경합/손상 방지)
const thumbIndexQueues = new Map();
function updateThumbIndex(dirPath, thumbSize, mutator) {
  const key = `${dirPath}|${thumbSizeDirName(thumbSize)}`;
  const prev = thumbIndexQueues.get(key) || Promise.resolve();
  const next = prev.then(async () => {
    try {
      const td = thumbCacheDir(dirPath, thumbSize);
      await fs.mkdir(td, { recursive: true });
      const idxPath = path.join(td, INDEX_NAME);
      let idx = null;
      try {
        const j = JSON.parse(await fs.readFile(idxPath, 'utf8'));
        if (j && j.version === 1 && j.items) idx = j;
      } catch { /* 없음/손상 → 새로 시작 */ }
      if (!idx) idx = { version: 1, size: Number(thumbSizeDirName(thumbSize)), items: {} };
      if (idx.size !== Number(thumbSizeDirName(thumbSize))) idx.size = Number(thumbSizeDirName(thumbSize));
      mutator(idx);
      const tmp = idxPath + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      await fs.writeFile(tmp, JSON.stringify(idx), 'utf8');
      await fs.rename(tmp, idxPath).catch(async () => {
        await fs.copyFile(tmp, idxPath).catch(() => {});
        await fs.rm(tmp, { force: true }).catch(() => {});
      });
    } catch (e) { console.error('thumb index update failed', e); }
  });
  thumbIndexQueues.set(key, next.catch(() => {}));
  return next;
}

// 폴더 단위 락: 썸네일 생성/저장(checkThumb 복구 복사 포함)과 초기화 삭제를 직렬화한다.
// 초기화 도중 진행 중인 쓰기가 삭제된 .dv_thumbs 를 다시 만드는 경합을 막는다.
const thumbDirChains = new Map();
function withThumbDirLock(dirPath, fn) {
  const prev = thumbDirChains.get(dirPath) || Promise.resolve();
  const run = prev.then(() => fn());
  thumbDirChains.set(dirPath, run.then(() => {}, () => {}));
  return run;
}

// 썸네일 초기화: 진행 중인 쓰기가 끝난 뒤 인덱스 큐를 비우고 폴더를 통째로 지운다
async function clearThumbsIn(dirPath) {
  return withThumbDirLock(dirPath, async () => {
    thumbGenByDir.set(dirPath, (thumbGenByDir.get(dirPath) || 0) + 1);
    const pending = [...thumbIndexQueues.entries()]
      .filter(([k]) => k.startsWith(dirPath + '|'))
      .map(([, v]) => v);
    if (pending.length) await Promise.allSettled(pending);
    for (const k of [...thumbIndexQueues.keys()]) {
      if (k.startsWith(dirPath + '|')) thumbIndexQueues.delete(k);
    }
    try {
      await fs.rm(path.join(dirPath, THUMB_DIR), { recursive: true, force: true });
    } catch (e) {
      console.error('clear thumbs failed', e);
      return false;
    }
    return true;
  });
}

// 이름순 목록을 저장 순서와 대조해 정렬한다 (삭제된 파일 제거, 새 파일은 맨 뒤에 추가)
function applyFileOrder(byNameList, savedOrder) {
  if (!savedOrder || savedOrder.length === 0) return byNameList;
  const byNameMap = new Map(byNameList.map((m) => [m.name, m]));
  const out = [];
  for (const name of savedOrder) {
    const m = byNameMap.get(name);
    if (m) { out.push(m); byNameMap.delete(name); }
  }
  for (const m of byNameList) {
    if (byNameMap.has(m.name)) { out.push(m); byNameMap.delete(m.name); }
  }
  return out;
}

async function listMediaIn(dirPath, thumbSize) {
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
    const ts = thumbSize ?? Array.from(loadThumbSizes())[0] ?? 170;
    out.push({ name: e.name, kind, path: abs, size: st.size, mod: Math.floor(st.mtimeMs), thumbPath: path.join(dirPath, THUMB_DIR, thumbSizeDirName(ts), e.name + '.jpg') });
  }
  // 동영상은 길이를 측정해 5분 초과면 재생 불가로 표시한다 (병렬 측정, 실패 시 차단 안 함)
  await Promise.all(out.map(async (m) => {
    if (m.kind !== 'video') return;
    const duration = await probeDuration(m.path).catch(() => undefined);
    if (typeof duration === 'number') {
      m.duration = duration;
      if (isTooLong(duration)) m.unsupportedLong = true;
    }
  }));
  out.sort((a, b) => byName(a.name, b.name));
  const saved = await readFileOrder(dirPath);
  const ordered = applyFileOrder(out, saved);
  // 유효한 순서 파일일 때만 동기화 결과를 다시 저장 (삭제분 제거/새 파일 추가 반영, 에러 없이 처리)
  if (saved) {
    const names = ordered.map((m) => m.name);
    const changed = saved.length !== names.length || saved.some((n, i) => n !== names[i]);
    if (changed) await writeFileOrder(dirPath, names);
  }
  return ordered;
}

async function readThumbIndex(dirPath, thumbSize) {
  try {
    const j = JSON.parse(await fs.readFile(path.join(thumbCacheDir(dirPath, thumbSize), INDEX_NAME), 'utf8'));
    if (j && j.version === 1 && j.items) return j;
  } catch { /* 없음/손상 */ }
  return null;
}
const writeThumbIndex = (dirPath, idx, thumbSize) =>
  updateThumbIndex(dirPath, thumbSize, (cur) => { cur.items = { ...(idx && idx.items ? idx.items : {}) }; });

// 크기별 캐시 + 레거시 JPG 재사용 + 인덱스 재구축.
// 인덱스가 없어도(손상 포함) 썸네일 JPG가 있고 원본보다 오래되지 않았으면 캐시로 인정한다.
// 복구 복사/인덱스 재기록을 폴더 락 안에서 수행해 초기화와 경합하지 않게 한다.
async function checkThumb(dirPath, thumbSize, list) {
  const gen = thumbGenByDir.get(dirPath) || 0;
  return withThumbDirLock(dirPath, async () => {
    if ((thumbGenByDir.get(dirPath) || 0) !== gen) return { ready: {}, sameOpt: false };
    return checkThumbLocked(dirPath, thumbSize, list);
  });
}

async function checkThumbLocked(dirPath, thumbSize, list) {
  const key = thumbSizeDirName(thumbSize);
  const td = thumbCacheDir(dirPath, thumbSize);
  const idx = await readThumbIndex(dirPath, thumbSize);
  const sameOpt = !!idx && idx.size === Number(key);
  let files = new Set();
  try { files = new Set(await fs.readdir(td)); } catch { /* 없음 */ }
  const legacyDir = path.join(dirPath, THUMB_DIR);
  let legacyFiles = new Set();
  try { legacyFiles = new Set(await fs.readdir(legacyDir)); } catch { /* 없음 */ }
  const ready = {};
  const recovered = {};
  for (const m of list) {
    const fileName = m.name + '.jpg';
    const it = idx && sameOpt ? idx.items[m.name] : null;
    if (it && it.size === m.size && it.mod === m.mod && files.has(fileName)) {
      ready[m.name] = thumbUrlFor(path.join(td, fileName), m, thumbSize);
      continue;
    }
    // 레거시 위치의 기존 JPG 재사용 (인덱스가 없어도 된다)
    if (legacyFiles.has(fileName)) {
      try {
        const [srcStat, thumbStat] = await Promise.all([
          fs.stat(m.path).catch(() => null),
          fs.stat(path.join(legacyDir, fileName)).catch(() => null),
        ]);
        if (srcStat && thumbStat && thumbStat.size > 0 && thumbStat.mtimeMs >= srcStat.mtimeMs - 1) {
          await fs.mkdir(td, { recursive: true }).catch(() => {});
          await fs.copyFile(path.join(legacyDir, fileName), path.join(td, fileName)).catch(() => {});
          ready[m.name] = thumbUrlFor(path.join(td, fileName), m, thumbSize);
          recovered[m.name] = { size: m.size, mod: m.mod };
          continue;
        }
      } catch { /* fall through */ }
    }
    // 크기별 위치에 JPG만 있는 경우(인덱스 소실)도 재사용하고 인덱스를 복구한다
    if (files.has(fileName)) {
      try {
        const [srcStat, thumbStat] = await Promise.all([
          fs.stat(m.path).catch(() => null),
          fs.stat(path.join(td, fileName)).catch(() => null),
        ]);
        if (srcStat && thumbStat && thumbStat.size > 0 && thumbStat.mtimeMs >= srcStat.mtimeMs - 1) {
          ready[m.name] = thumbUrlFor(path.join(td, fileName), m, thumbSize);
          recovered[m.name] = { size: m.size, mod: m.mod };
        }
      } catch { /* fall through */ }
    }
  }
  if (Object.keys(recovered).length > 0) {
    await updateThumbIndex(dirPath, thumbSize, (cur) => {
      for (const [name, meta] of Object.entries(recovered)) cur.items[name] = meta;
    });
  }
  return { ready, sameOpt };
}

const runFfmpeg = (args, opts = {}) =>
  new Promise((resolve, reject) => {
    const bin = ffmpegPath();
    if (!bin) { reject(new Error('ffmpeg unavailable')); return; }
    const proc = spawn(bin, args, { windowsHide: true });
    if (opts.trackConvert) activeConvertChild = proc;
    let err = '';
    let lastPct = -1;
    proc.stderr.on('data', (d) => {
      err += d;
      if (err.length > 65536) err = err.slice(-65536);
      if (opts.onProgress) {
        const dm = /Duration: (\d+):(\d+):([\d.]+)/.exec(err);
        const tm = /time=(\d+):(\d+):([\d.]+)/g;
        let m, last = null;
        while ((m = tm.exec(err))) last = m;
        if (dm && last) {
          const totalUs = (Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3])) * 1e6;
          const curUs = (Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])) * 1e6;
          if (totalUs > 0) {
            const pct = Math.min(100, Math.max(0, Math.round((curUs / totalUs) * 100)));
            if (pct !== lastPct) { lastPct = pct; opts.onProgress(pct); }
          }
        }
      }
    });
    proc.on('error', (e) => { if (activeConvertChild === proc) activeConvertChild = null; reject(e); });
    proc.on('close', (code) => {
      if (activeConvertChild === proc) activeConvertChild = null;
      if (code === 0) resolve();
      else if (opts.trackConvert && (optimizeCancelRequested || convertCancelRequested)) reject(new Error('cancelled'));
      else reject(new Error(`ffmpeg exit ${code}: ${err.slice(-500)}`));
    });
  });

// 동영상 썸네일을 ffmpeg 로 추출해 .dv_thumbs 에 저장하고 media:// URL 반환
async function videoThumbLocked(dirPath, name, thumbSize, meta) {
  const src = path.join(dirPath, name);
  // 방어: 5분 초과 동영상은 썸네일도 추출하지 않는다
  if (isTooLong(await probeDuration(src).catch(() => undefined))) throw new Error(TOO_LONG_MSG);
  const td = thumbCacheDir(dirPath, thumbSize);
  await fs.mkdir(td, { recursive: true });
  const out = path.join(td, name + '.jpg');
  const tmp = out + '.tmp.jpg';
  try {
    const args = toVideoThumbArgs(src, tmp, thumbSize);
    await runFfmpeg(args);
    const st = await fs.stat(tmp).catch(() => null);
    if (!st || st.size === 0) throw new Error('ffmpeg thumb empty');
    await fs.rename(tmp, out).catch(async () => { await fs.copyFile(tmp, out); await fs.rm(tmp, { force: true }).catch(() => {}); });
    await updateThumbIndex(dirPath, thumbSize, (idx) => { idx.items[name] = meta; });
    return thumbUrlFor(out, meta, thumbSize);
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

function toVideoThumbArgs(src, out, thumbSize) {
  const box = Math.max(16, Math.floor(thumbSize) || 170);
  return ['-y', '-ss', '1', '-i', src, '-frames:v', '1', '-update', '1',
    '-vf', `scale=${box}:${box}:force_original_aspect_ratio=decrease`, '-q:v', '3', out];
}

// ---- 방어: 영화 등 너무 긴 동영상은 재생/썸네일/변환 대상에서 제외 ----
// 5분(300초)을 초과하면 unsupportedLong 으로 표시한다. 측정 실패 시 undefined(차단 안 함).
const MAX_VIDEO_SEC = 300;
const TOO_LONG_MSG = '5분이 넘는 동영상은 지원하지 않습니다.';

// 동영상 재생 시간(초) 측정 — Duration 파싱만으로 디코딩 없이 빠르게 판정한다 (실패 시 undefined)
function probeDuration(filePath) {
  return new Promise((resolve) => {
    const bin = ffmpegPath();
    if (!bin) { resolve(undefined); return; }
    const proc = spawn(bin, ['-hide_banner', '-i', filePath], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const m = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(err);
      if (!m) { resolve(undefined); return; }
      const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      resolve(Number.isFinite(sec) && sec >= 0 ? sec : undefined);
    };
    proc.stderr.on('data', (d) => { err += d; if (/Duration:/.test(err)) finish(); });
    proc.on('close', finish);
    proc.on('error', finish);
    // 헤더 읽기 지연 시 무한 대기 방지
    setTimeout(() => { try { proc.kill(); } catch { /* 무시 */ } finish(); }, 8000);
  });
}

const isTooLong = (duration) => typeof duration === 'number' && duration > MAX_VIDEO_SEC;


// ---- 재생 가능 변환 (같은 이름 .mp4 로 교체, 성공 시 원본 삭제) ----
// ffmpeg 로 스트림 정보만 읽어 코덱을 판별한다 (ffprobe 대체)
function probeStreams(filePath) {
  return new Promise((resolve) => {
    const bin = ffmpegPath();
    if (!bin) { resolve(null); return; }
    const proc = spawn(bin, ['-hide_banner', '-i', filePath], { windowsHide: true });
    let err = '';
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', () => resolve(null));
    proc.on('close', () => {
      const v = /Stream #\d+:\d+.*Video:\s*([A-Za-z0-9_]+)/.exec(err);
      const a = /Stream #\d+:\d+.*Audio:\s*([A-Za-z0-9_]+)/.exec(err);
      resolve({ video: v ? v[1].toLowerCase() : null, audio: a ? a[1].toLowerCase() : null });
    });
  });
}
const isH264 = (c) => c === 'h264';
const isAac = (c) => c === 'aac' || c === null;

async function pathExists(p) { try { await fs.stat(p); return true; } catch { return false; } }

// 재생 시 자동 변환과 동일한 판정: 확장자뿐 아니라 실제 코덱까지 검사한다.
// 재생 불가 포맷(avi/wmv/flv/mkv)은 무조건 변환 대상이고, mp4/mov 도
// 비디오가 h264 가 아니거나 오디오가 aac 가 아니면 변환 대상으로 본다.
// (코덱을 읽지 못하면 재생 가능으로 보고 건너뛴다)
async function probePlayable(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (!BROWSER_VID_EXTS.includes(ext)) return false;
  const streams = await probeStreams(filePath);
  if (!streams || !streams.video) return true;
  return isH264(streams.video) && isAac(streams.audio);
}

async function convertAndReplace(filePath, onProgress) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath).replace(/\.[^.]+$/, '');
  let target = path.join(dir, base + '.mp4');
  for (let n = 1; await pathExists(target); n++) target = path.join(dir, `${base} (${n}).mp4`);

  const tmp = target + '.tmp.mp4';
  const streams = await probeStreams(filePath);
  const copyOnly = streams && isH264(streams.video) && isAac(streams.audio);
  const args = copyOnly
    ? ['-y', '-i', filePath, '-c', 'copy', '-movflags', '+faststart', tmp]
    : ['-y', '-i', filePath, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '23',
       '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', tmp];
  try {
    await runFfmpeg(args, onProgress ? { onProgress, trackConvert: true } : {});
  } catch (e) {
    // 변환 실패(깨진 원본 등): 임시 파일만 정리하고 원본은 그대로 유지한다
    await fs.rm(tmp, { force: true }).catch(() => {});
    if (convertCancelRequested) throw new Error('cancelled');
    throw e;
  }

  try {
    const tst = await fs.stat(tmp).catch(() => null);
    if (!tst || tst.size === 0) throw new Error('transcode empty');
    const head = Buffer.alloc(12);
    const fh = await fs.open(tmp, 'r');
    try { await fh.read(head, 0, 12, 0); } finally { await fh.close(); }
    if (head.toString('ascii', 4, 8) !== 'ftyp') throw new Error('not an mp4');

    if (await pathExists(target)) throw new Error('target appeared during transcode');
    await fs.copyFile(tmp, target);
    await fs.rm(tmp, { force: true }).catch(() => {});
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    if (convertCancelRequested) throw new Error('cancelled');
    throw e;
  }
  // 교체 성공 후에만 원본 삭제 (실패하면 원본 유지) + 구 썸네일/인덱스 정리 (새 .mp4 이름으로 재생성됨)
  await fs.rm(filePath, { force: true }).catch(() => {});
  const old = path.basename(filePath);
  const newName = path.basename(target);
  for (const sizeKey of loadThumbSizes()) {
    const oldThumb = path.join(thumbCacheDir(dir, sizeKey), old + '.jpg');
    const newThumb = path.join(thumbCacheDir(dir, sizeKey), newName + '.jpg');
    await fs.copyFile(oldThumb, newThumb).catch(() => {});
    await fs.rm(oldThumb, { force: true }).catch(() => {});
    await updateThumbIndex(dir, sizeKey, (idx) => {
      if (idx.items[old]) { idx.items[newName] = idx.items[old]; delete idx.items[old]; }
    });
  }
  await fs.rm(path.join(dir, THUMB_DIR, old + '.jpg'), { force: true }).catch(() => {});
  // 정렬 순서: 변환된 새 파일명에 같은 자리를 이어받게 한다
  const ord = await readFileOrder(dir);
  if (ord) {
    const at = ord.indexOf(old);
    if (at >= 0) { ord[at] = path.basename(target); await writeFileOrder(dir, ord); }
  }
  return target;
}

const inFlight = new Map();
let convertCancelRequested = false;
let optimizeCancelRequested = false;

// 재생용 URL 보장: 브라우저 재생 가능 포맷이면 그대로, 아니면 변환해 같은 폴더의 .mp4 로 교체하고 그 URL 반환
async function ensurePlayable(filePath, onProgress) {
  // 방어: 5분 초과 동영상은 변환하지 않고 거부한다
  if (isTooLong(await probeDuration(filePath).catch(() => undefined))) throw new Error(TOO_LONG_MSG);
  const ext = path.extname(filePath).toLowerCase();
  if (BROWSER_VID_EXTS.includes(ext)) return mediaUrl(filePath);
  if (inFlight.has(filePath)) return inFlight.get(filePath);
  const p = (async () => {
    convertCancelRequested = false;
    const replaced = await convertAndReplace(filePath, onProgress);
    return mediaUrl(replaced);
  })();
  inFlight.set(filePath, p);
  try { return await p; } finally { inFlight.delete(filePath); }
}

// 폴더 내 재생 불가 동영상을 찾아 일괄 변환 (원본 삭제, .mp4 로 교체)
// 진행 상황은 'optimize:progress' 이벤트로 전송하고, 취소 시 진행 중이던 파일은 원본을 유지한다.
async function optimizeFolder(win, dirPath) {
  const send = (data) => {
    if (win && !win.isDestroyed()) win.webContents.send('optimize:progress', data);
  };
  optimizeCancelRequested = false;
  const items = await listMediaIn(dirPath);
  const videos = items.filter((m) => m.kind === 'video');
  const targets = [];
  for (const v of videos) {
    // 방어: 5분 초과 동영상은 일괄 변환 대상에서도 제외한다
    if (v.unsupportedLong || isTooLong(v.duration)) continue;
    if (!(await probePlayable(v.path))) targets.push(v);
  }
  if (targets.length === 0) return { ok: true, total: 0, done: 0, skipped: 0, cancelled: false, failedFiles: [] };
  let done = 0, skipped = 0;
  const failedFiles = [];
  for (let i = 0; i < targets.length; i++) {
    if (optimizeCancelRequested) break;
    const v = targets[i];
    send({ phase: 'converting', current: i + 1, total: targets.length, name: v.name, pct: 0, done, skipped, failedFiles: [...failedFiles] });
    try {
      await convertAndReplace(v.path, (pct) =>
        send({ phase: 'converting', current: i + 1, total: targets.length, name: v.name, pct, done, skipped, failedFiles: [...failedFiles] }));
      done++;
    } catch (e) {
      if (optimizeCancelRequested || (e && e.message === 'cancelled')) break;
      console.error('optimize failed', v.name, e);
      skipped++;
      failedFiles.push(v.name);
    }
  }
  const cancelled = optimizeCancelRequested;
  send({ phase: 'done', total: targets.length, done, skipped, cancelled, failedFiles });
  return { ok: true, total: targets.length, done, skipped, cancelled, failedFiles };
}

// ===== GBZ (병합/풀기) =====
// .gbz 확장자 + ZIP 구조(stored)만으로 인식한다. 내부 이름은 01.jpg, 02.jpg ... 순서 번호+확장자.
let gbzSeqCache = {};
try { gbzSeqCache = readSettings().gbzSeq || {}; } catch { gbzSeqCache = {}; }
function gbzBaseName() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return `${String(d.getFullYear()).slice(-2)}${p2(d.getMonth() + 1)}${p2(d.getDate())}${p2(d.getHours())}${p2(d.getMinutes())}`;
}
async function nextGbzFileName(dirPath) {
  const base = gbzBaseName();
  let n = typeof gbzSeqCache[base] === 'number' ? gbzSeqCache[base] : 0;
  for (let tries = 0; tries < 10000; tries++) {
    const candidate = n === 0 ? `${base}${GBZ_EXT}` : `${base}(${n})${GBZ_EXT}`;
    if (!(await pathExists(path.join(dirPath, candidate)))) {
      gbzSeqCache[base] = n + 1;
      await updateSettings({ gbzSeq: gbzSeqCache });
      return candidate;
    }
    n++;
  }
  throw new Error('GBZ 파일명을 만들 수 없습니다.');
}
async function loadGZip(gbzPath) {
  const data = await fs.readFile(gbzPath);
  return JSZip.loadAsync(data);
}
function gbzEntries(zip) {
  const out = [];
  zip.forEach((rel, f) => {
    if (f.dir) return;
    const name = rel.split('/').pop();
    if (!name || name.startsWith('.')) return;
    const kind = classify(name);
    if (!kind) return;
    out.push({ name, kind, size: f._data && f._data.uncompressedSize ? f._data.uncompressedSize : 0, mod: f.date ? f.date.getTime() : 0, _file: f });
  });
  out.sort((a, b) => byName(a.name, b.name));
  return out;
}

async function gbzMerge(dirPath, names, keepOriginals) {
  // 병합 중 초기화와 경합하지 않도록 폴더 락 안에서 수행하고,
  // 내부 삭제는 이미 락을 잡은 상태이므로 잠금 해제 버전을 호출한다
  return withThumbDirLock(dirPath, () => gbzMergeLocked(dirPath, names, keepOriginals));
}

async function gbzMergeLocked(dirPath, names, keepOriginals) {
  if (!Array.isArray(names) || names.length < 2) throw new Error('병합할 파일을 2개 이상 선택하세요.');
  const zip = new JSZip();
  for (let i = 0; i < names.length; i++) {
    const srcName = names[i];
    const srcPath = path.join(dirPath, srcName);
    const st = await fs.stat(srcPath).catch(() => null);
    if (!st || !st.isFile()) throw new Error(`파일을 찾을 수 없습니다: ${srcName}`);
    if (classify(srcName) !== 'image') throw new Error(`사진만 병합할 수 있습니다: ${srcName}`);
    const data = await fs.readFile(srcPath);
    const ext = path.extname(srcName).toLowerCase();
    const inner = `${String(i + 1).padStart(2, '0')}${ext}`;
    zip.file(inner, data, { compression: 'STORE' });
  }
  const fileName = await nextGbzFileName(dirPath);
  const filePath = path.join(dirPath, fileName);
  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  await fs.writeFile(filePath, buf);
  const ord = await readFileOrder(dirPath);
  if (ord) await writeFileOrder(dirPath, [...ord.filter((n) => n !== fileName), fileName]);
  if (!keepOriginals) {
    for (const srcName of names) {
      await deleteMediaInLocked(dirPath, srcName).catch(() => {});
    }
    const ord2 = await readFileOrder(dirPath);
    if (ord2) await writeFileOrder(dirPath, [...ord2.filter((n) => n !== fileName), fileName]);
  }
  return { fileName, filePath };
}
async function gbzExtract(dirPath, name) {
  const gbzPath = path.join(dirPath, name);
  const zip = await loadGZip(gbzPath);
  const entries = gbzEntries(zip);
  if (entries.length === 0) throw new Error('GBZ 안에 파일이 없습니다.');
  const extracted = [];
  for (const e of entries) {
    const data = await e._file.async('nodebuffer');
    const ext = path.extname(e.name);
    const stem = path.basename(e.name, ext);
    let outName = e.name;
    for (let n = 1; await pathExists(path.join(dirPath, outName)); n++) outName = `${stem}(${n})${ext}`;
    await fs.writeFile(path.join(dirPath, outName), data);
    extracted.push(outName);
    const ord = await readFileOrder(dirPath);
    if (ord) await writeFileOrder(dirPath, [...ord.filter((n) => n !== outName), outName]);
  }
  return { extracted };
}
async function gbzList(gbzPath) {
  const zip = await loadGZip(gbzPath);
  return gbzEntries(zip).map(({ name, kind, size, mod }) => ({ name, kind, size, mod }));
}
async function gbzExtractEntry(gbzPath, entryName) {
  const zip = await loadGZip(gbzPath);
  const f = zip.file(entryName);
  if (!f) throw new Error('GBZ 항목을 찾을 수 없습니다.');
  const data = await f.async('nodebuffer');
  const hash = crypto.createHash('md5').update(gbzPath + '|' + entryName).digest('hex').slice(0, 12);
  const ext = path.extname(entryName) || '.jpg';
  const tmpDir = path.join(require('os').tmpdir(), 'dentalview-gbz');
  await fs.mkdir(tmpDir, { recursive: true });
  const out = path.join(tmpDir, `${hash}${ext}`);
  await fs.writeFile(out, data);
  return out;
}

async function gbzThumbLocked(dirPath, name, thumbSize, meta) {
  const gbzPath = path.join(dirPath, name);
  const td = thumbCacheDir(dirPath, thumbSize);
  await fs.mkdir(td, { recursive: true });
  const out = path.join(td, name + '.jpg');
  const entries = gbzEntries(await loadGZip(gbzPath));
  if (entries.length === 0) throw new Error('GBZ 안에 파일이 없습니다.');
  const first = entries[0];
  if (first.kind === 'image') {
    // 일반 이미지와 같은 캔버스에서 검은 배경의 JPEG 썸네일을 만든다.
    return { bytes: await first._file.async('uint8array'), mime: MIME[path.extname(first.name).toLowerCase()] };
  }
  const tmpFile = await gbzExtractEntry(gbzPath, first.name);
  let stored = false;
  try {
    if (first.kind === 'video') {
      await videoThumbLocked(path.dirname(tmpFile), path.basename(tmpFile), thumbSize, meta);
      await fs.copyFile(path.join(thumbCacheDir(path.dirname(tmpFile), thumbSize), path.basename(tmpFile) + '.jpg'), out).catch(() => {});
      stored = await pathExists(out);
    }
  } finally {
    await fs.rm(tmpFile, { force: true }).catch(() => {});
  }
  if (!stored) throw new Error('GBZ 썸네일을 만들 수 없습니다.');
  await updateThumbIndex(dirPath, thumbSize, (idx) => { idx.items[name] = meta; });
  return thumbUrlFor(out, meta, thumbSize);
}

async function saveThumbLocked(dirPath, name, buffer, thumbSize, meta) {
  const td = thumbCacheDir(dirPath, thumbSize);
  await fs.mkdir(td, { recursive: true });
  await fs.writeFile(path.join(td, name + '.jpg'), buffer);
  await updateThumbIndex(dirPath, thumbSize, (idx) => { idx.items[name] = meta; });
  return thumbUrlFor(path.join(td, name + '.jpg'), meta, thumbSize);
}

// 파일 삭제/이동은 폴더 락 안에서 수행해 초기화 중 인덱스가 되살아나지 않게 한다
async function deleteMediaIn(dirPath, name) {
  return withThumbDirLock(dirPath, () => deleteMediaInLocked(dirPath, name));
}

async function moveMedia(srcDir, dstDir, name) {
  if (srcDir === dstDir) return moveMediaLocked(srcDir, dstDir, name);
  // 이동 방향과 무관하게 같은 순서로 잠근다.
  const [first, second] = [srcDir, dstDir].sort();
  return withThumbDirLock(first, () =>
    withThumbDirLock(second, () => moveMediaLocked(srcDir, dstDir, name)));
}

async function deleteMediaInLocked(dirPath, name) {
  await fs.rm(path.join(dirPath, name), { force: true });
  await fs.rm(path.join(dirPath, THUMB_DIR, name + '.jpg'), { force: true });
  await fs.rm(path.join(dirPath, '.dv_playable', name.replace(/\.[^.]+$/, '') + '.mp4'), { force: true });
  for (const sizeKey of loadThumbSizes()) {
    await fs.rm(path.join(thumbCacheDir(dirPath, sizeKey), name + '.jpg'), { force: true }).catch(() => {});
    await updateThumbIndex(dirPath, sizeKey, (idx) => { delete idx.items[name]; });
  }
  // 정렬 순서 목록에서도 제거
  const ord = await readFileOrder(dirPath);
  if (ord) await writeFileOrder(dirPath, ord.filter((n) => n !== name));
}

async function moveMediaLocked(srcDir, dstDir, name) {
  if (srcDir === dstDir) return;
  await fs.mkdir(dstDir, { recursive: true });
  // 대상 폴더에 같은 이름이 있으면 (1), (2)... 를 붙여 새 이름으로 저장
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  let destName = name;
  let i = 1;
  while (true) {
    try { await fs.access(path.join(dstDir, destName)); } catch { break; }
    destName = `${stem} (${i})${ext}`;
    i += 1;
  }
  await fs.copyFile(path.join(srcDir, name), path.join(dstDir, destName));
  await fs.rm(path.join(srcDir, name), { force: true });
  await fs.rm(path.join(srcDir, THUMB_DIR, name + '.jpg'), { force: true });
  for (const sizeKey of loadThumbSizes()) {
    const srcThumb = path.join(thumbCacheDir(srcDir, sizeKey), name + '.jpg');
    const dstThumb = path.join(thumbCacheDir(dstDir, sizeKey), destName + '.jpg');
    const sIdx = await readThumbIndex(srcDir, sizeKey);
    const meta = sIdx && sIdx.items[name] ? sIdx.items[name] : null;
    try {
      await fs.mkdir(path.dirname(dstThumb), { recursive: true });
      await fs.copyFile(srcThumb, dstThumb);
    } catch { /* 썸네일 없음 */ }
    await fs.rm(srcThumb, { force: true }).catch(() => {});
    await updateThumbIndex(srcDir, sizeKey, (idx) => { delete idx.items[name]; });
    if (meta) await updateThumbIndex(dstDir, sizeKey, (idx) => { idx.items[destName] = meta; });
  }
  const sOrd = await readFileOrder(srcDir);
  if (sOrd) await writeFileOrder(srcDir, sOrd.filter((n) => n !== name));
  const dOrd = await readFileOrder(dstDir);
  if (dOrd) await writeFileOrder(dstDir, [...dOrd.filter((n) => n !== destName), destName]);
}

// ===== 화면 캡쳐 =====
let captureState = { overlay: null, image: null, dir: null, mainWin: null, bounds: null, viewerOffset: null };
let captureCounter = null; // 최근 발급 번호 (날짜 무관 누적)

function nextCaptureName() {
  const all = readSettings();
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  if (all.captureDate !== ymd) {
    captureCounter = 0;
  } else if (captureCounter === null) {
    captureCounter = typeof all.captureCounter === 'number' ? all.captureCounter : 0;
  }
  if (typeof captureCounter !== 'number') captureCounter = 0;
  captureCounter += 1;
  const seq = String(captureCounter).padStart(3, '0');
  updateSettings({ captureCounter, captureDate: ymd });
  return `${ymd}-${seq}.jpg`;
}

function closeOverlay() {
  if (captureState.overlay && !captureState.overlay.isDestroyed()) {
    captureState.overlay.close();
  }
  captureState.overlay = null;
}

function restoreMainWindow() {
  const win = captureState.mainWin;
  if (win && !win.isDestroyed()) {
    if (!win.isVisible()) win.show();
    win.focus();
  }
  captureState.mainWin = null;
}

function cancelCapture() {
  closeOverlay();
  captureState.image = null;
  captureState.dir = null;
  captureState.bounds = null;
  captureState.viewerOffset = null;
  restoreMainWindow();
}

async function startCapture(dir) {
  try {
    if (!dir) return { ok: false, error: '저장할 폴더가 없습니다.' };
    await fs.mkdir(dir, { recursive: true });
    const mainWin = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    captureState.mainWin = mainWin || null;
    if (mainWin && !mainWin.isDestroyed()) mainWin.hide();
    await new Promise((r) => setTimeout(r, 350));

    const display = screen.getPrimaryDisplay();
    const bounds = display.bounds;
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: bounds.width, height: bounds.height },
    });
    const primary = sources.find((s) => s.display_id === String(display.id)) || sources[0];
    if (!primary) {
      restoreMainWindow();
      return { ok: false, error: '화면 캡쳐 소스를 찾을 수 없습니다.' };
    }
    captureState.image = primary.thumbnail;
    captureState.dir = dir;
    captureState.bounds = bounds;

    closeOverlay();
    const overlay = new BrowserWindow({
      x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
      frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true,
      resizable: false, movable: false, hasShadow: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true, nodeIntegration: false,
      },
    });
    overlay.setAlwaysOnTop(true, 'screen-saver');
    overlay.loadFile(path.join(__dirname, 'capture-overlay.html'));
    captureState.overlay = overlay;
    overlay.on('closed', () => { if (captureState.overlay === overlay) captureState.overlay = null; });
    return { ok: true };
  } catch (e) {
    console.error('capture start failed', e);
    cancelCapture();
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

// 뷰어 캡쳐: 메인 창을 숨기지 않고 현재 창을 그대로 캡쳐해 뷰어 영역 안에서만 드래그
// rect는 뷰어 영역(areaRef)의 CSS 픽셀 좌표(뷰포트 기준). 저장 방식은 헤더 캡쳐와 동일.
async function startViewerCapture(dir, rect) {
  try {
    if (!dir) return { ok: false, error: '저장할 폴더가 없습니다.' };
    if (!rect || !(rect.width > 0) || !(rect.height > 0)) return { ok: false, error: '캡쳐 영역이 없습니다.' };
    await fs.mkdir(dir, { recursive: true });
    const mainWin = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    if (!mainWin || mainWin.isDestroyed() || !mainWin.webContents) return { ok: false, error: '메인 창을 찾을 수 없습니다.' };
    captureState.mainWin = mainWin;
    const image = await mainWin.webContents.capturePage();
    if (!image || image.isEmpty()) return { ok: false, error: '화면 캡쳐에 실패했습니다.' };
    captureState.image = image;
    captureState.dir = dir;
    const contentBounds = mainWin.getContentBounds();
    // capturePage()는 창 전체 콘텐츠 기준 이미지이므로 bounds도 전체 콘텐츠 크기로 잡아야
    // confirmCapture의 sx/sy(실픽셀/DIP 스케일)가 맞는다 (뷰어 영역 크기로 잡으면 크롭이 어긋남)
    captureState.bounds = { width: contentBounds.width, height: contentBounds.height };
    // CSS 픽셀을 창 좌표(DIP)로 변환한다. 화면 배율은 confirmCapture에서 처리한다.
    const zoom = mainWin.webContents.getZoomFactor();
    const x = Math.round(rect.x * zoom);
    const y = Math.round(rect.y * zoom);
    captureState.viewerOffset = { x, y };
    closeOverlay();
    const overlay = new BrowserWindow({
      x: contentBounds.x + x, y: contentBounds.y + y,
      width: Math.round((rect.x + rect.width) * zoom) - x,
      height: Math.round((rect.y + rect.height) * zoom) - y,
      frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true,
      resizable: false, movable: false, hasShadow: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true, nodeIntegration: false,
      },
    });
    overlay.setAlwaysOnTop(true, 'screen-saver');
    overlay.loadFile(path.join(__dirname, 'capture-overlay.html'));
    captureState.overlay = overlay;
    overlay.on('closed', () => { if (captureState.overlay === overlay) captureState.overlay = null; });
    return { ok: true };
  } catch (e) {
    console.error('viewer capture start failed', e);
    cancelCapture();
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

async function confirmCapture(rect) {
  try {
    if (!captureState.image || !captureState.dir || !rect) return { ok: false, error: '캡쳐 상태가 아닙니다.' };
    const img = captureState.image;
    const size = img.getSize();
    const b = captureState.bounds;
    const sx = b && b.width ? size.width / b.width : 1;
    const sy = b && b.height ? size.height / b.height : 1;
    const off = captureState.viewerOffset || { x: 0, y: 0 };
    const cx = Math.min(size.width - 1, Math.max(0, Math.round((rect.x + off.x) * sx)));
    const cy = Math.min(size.height - 1, Math.max(0, Math.round((rect.y + off.y) * sy)));
    const cw = Math.min(size.width - cx, Math.max(1, Math.round(rect.width * sx)));
    const ch = Math.min(size.height - cy, Math.max(1, Math.round(rect.height * sy)));
    const cropped = img.crop({ x: cx, y: cy, width: cw, height: ch });
    const fileName = nextCaptureName();
    const filePath = path.join(captureState.dir, fileName);
    await fs.mkdir(captureState.dir, { recursive: true });
    await fs.writeFile(filePath, cropped.toJPEG(90));
    // 캡쳐 파일은 정렬 순서 맨 뒤에 추가 (순서 파일이 있을 때만 갱신)
    const capOrd = await readFileOrder(captureState.dir);
    if (capOrd) await writeFileOrder(captureState.dir, [...capOrd.filter((n) => n !== fileName), fileName]);
    const dir = captureState.dir;
    const win = captureState.mainWin;
    closeOverlay();
    captureState.image = null;
    captureState.dir = null;
    captureState.bounds = null;
    captureState.viewerOffset = null;
    restoreMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send('capture:saved', { filePath, fileName, dir });
    return { ok: true, filePath, fileName };
  } catch (e) {
    console.error('capture confirm failed', e);
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 900, minHeight: 600,
    title: 'Dental Viewer', autoHideMenuBar: true,
    icon: path.join(__dirname, 'icon.png'),
    // 실행 시 항상 전체화면으로 시작 (우상단 버튼으로 창모드 전환 가능)
    fullscreen: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false,
    },
  });
  if (process.env.VITE_DEV_SERVER_URL) win.loadURL(process.env.VITE_DEV_SERVER_URL);
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  // 저장된 UI 크기를 처음 로드 전에 적용한다 (깜박임 방지)
  applyUiZoom(win);
  win.webContents.once('did-finish-load', () => applyUiZoom(win));
  return win;
}

// ---- UI 크기(zoom): 수동 조절만. 저장값이 없으면 100%로 시작 (해상도 자동 맞춤 없음) ----
const UI_ZOOM_MIN = 0.5;
const UI_ZOOM_MAX = 2.0;
function normalizeUiZoom(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const stepped = Math.round(v * 10) / 10;
  return Math.min(UI_ZOOM_MAX, Math.max(UI_ZOOM_MIN, stepped));
}
function storedUiZoom() {
  return normalizeUiZoom(readSettings().uiZoom) ?? 1;
}
function applyUiZoom(win, zoom) {
  if (!win || win.isDestroyed()) return;
  // 값을 직접 넘긴 경우 그 값을 적용한다. 디스크 재독은 비동기 저장보다 늦어 한 단계 밀릴 수 있다.
  const z = normalizeUiZoom(zoom) ?? storedUiZoom();
  try { win.webContents.setZoomFactor(z); } catch { /* 무시 */ }
}

// media:// 스킴을 privileged 로 등록해야 BrowserWindow 에서 하위 리소스로 로딩할 수 있다.
// (registerSchemesAsPrivileged 는 app 'ready' 전에 호출해야 적용된다)
protocol.registerSchemesAsPrivileged([
  { scheme: 'media', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

app.whenReady().then(() => {
  const gbzTmpDir = path.join(require('os').tmpdir(), 'dentalview-gbz');
  fs.rm(gbzTmpDir, { recursive: true, force: true }).catch(() => {});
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
  ipcMain.handle('fs:listMedia', async (_e, dirPath, thumbSize) => listMediaIn(dirPath, thumbSize));
  ipcMain.handle('fs:setFileOrder', async (_e, dirPath, names) => {
    if (Array.isArray(names) && names.every((n) => typeof n === 'string')) await writeFileOrder(dirPath, names);
    return true;
  });
  ipcMain.handle('fs:checkThumbs', async (_e, dirPath, thumbSize, list) => checkThumb(dirPath, thumbSize, list));
  ipcMain.handle('fs:saveThumb', async (_e, dirPath, name, base64, thumbSize, meta) =>
    saveThumb(dirPath, name, Buffer.from(base64, 'base64'), thumbSize, meta));
  ipcMain.handle('fs:videoThumb', async (_e, dirPath, name, thumbSize, meta) =>
    videoThumb(dirPath, name, thumbSize, meta));
  ipcMain.handle('fs:ensurePlayable', async (e, filePath) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    return ensurePlayable(filePath, (pct) => {
      if (win && !win.isDestroyed()) win.webContents.send('convert:progress', { filePath, pct });
    });
  });
  ipcMain.handle('optimize:folder', async (e, dirPath) => optimizeFolder(BrowserWindow.fromWebContents(e.sender), dirPath));
  ipcMain.handle('optimize:cancel', () => {
    optimizeCancelRequested = true;
    if (activeConvertChild) activeConvertChild.kill();
    return true;
  });
  ipcMain.handle('fs:deleteMedia', async (_e, dirPath, name) => { await deleteMediaIn(dirPath, name); return true; });
  ipcMain.handle('fs:moveMedia', async (_e, srcDir, dstDir, name) => { await moveMedia(srcDir, dstDir, name); return true; });
  ipcMain.handle('gbz:merge', (_e, dirPath, names, keepOriginals) => gbzMerge(dirPath, names, !!keepOriginals));
  ipcMain.handle('gbz:extract', (_e, dirPath, name) => gbzExtract(dirPath, name));
  ipcMain.handle('gbz:list', (_e, gbzPath) => gbzList(gbzPath));
  ipcMain.handle('gbz:extractEntry', (_e, gbzPath, entryName) => gbzExtractEntry(gbzPath, entryName));
  ipcMain.handle('gbz:thumb', (_e, dirPath, name, thumbSize, meta) => gbzThumb(dirPath, name, thumbSize, meta));
  ipcMain.handle('fs:clearThumbs', async (_e, dirPath) => clearThumbsIn(dirPath));
  ipcMain.handle('settings:get', async () => readSettings());
  // 헤더 Exit 버튼: 프로그램 종료 (preload의 quit() 대응)
  ipcMain.handle('app:quit', () => { app.quit(); });

  ipcMain.handle('settings:set', async (_e, key, value) => {
    await updateSettings({ [key]: value });
    return true;
  });
  ipcMain.handle('convert:cancel', () => {
    convertCancelRequested = true;
    if (activeConvertChild) { try { activeConvertChild.kill(); } catch { /* 무시 */ } }
    return true;
  });
  // 화면 캡쳐
  ipcMain.handle('capture:start', (_e, dir) => startCapture(dir));
  ipcMain.handle('capture:startViewer', (_e, dir, rect) => startViewerCapture(dir, rect));
  ipcMain.handle('capture:getScreenshot', () => captureState.image ? captureState.image.toDataURL() : '');
  ipcMain.handle('capture:confirm', (_e, rect) => confirmCapture(rect));
  ipcMain.handle('capture:cancel', () => { cancelCapture(); return true; });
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
  // 창 최소화 (헤더 최소화 버튼용)
  ipcMain.handle('window:minimize', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (win && !win.isDestroyed()) win.minimize();
    return true;
  });
  // UI 크기: 저장된 수동 줌값 조회/변경 (헤더 - / % / + 버튼용)
  ipcMain.handle('ui:getZoom', () => storedUiZoom());
  ipcMain.handle('ui:setZoom', async (e, value) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const z = normalizeUiZoom(value) ?? 1;
    // 요청받은 값을 즉시 적용하고, 저장은 그 뒤에 완료를 기다린다 (한 단계 밀리는 적용 방지)
    applyUiZoom(win, z);
    await updateSettings({ uiZoom: z });
    return z;
  });

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

// 렌더러가 media:// 요청을 취소할 때 undici가 던지는 예외처럼,
// 메인 프로세스 전체를 멈추는 치명 예외는 여기서 흡수한다.
process.on('uncaughtException', (err) => {
  console.error('uncaughtException (흡수됨):', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection (흡수됨):', reason);
});

app.on('before-quit', () => { const gbzTmpDir = path.join(require('os').tmpdir(), 'dentalview-gbz'); fs.rm(gbzTmpDir, { recursive: true, force: true }).catch(() => {}); });
