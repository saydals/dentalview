// Electron 렌더러 미디어 유틸: 메인 프로세스(window.api)를 통한 폴더 스캔 / 썸네일 생성
import type { FolderEntry, MediaFile } from '../electron';

export type { FolderEntry, MediaFile };
export type Kind = 'image' | 'video' | 'gbz';
export const THUMB_DIR = '.dv_thumbs';

const BROWSER_VID_EXTS = ['.mp4', '.mov'];

export function classify(name: string): Kind | null {
  if (!name || name.startsWith('.')) return null;
  const l = name.toLowerCase();
  if (/\.(jpe?g|png|webp|bmp|gif)$/.test(l)) return 'image';
  if (['.mp4', '.avi', '.wmv', '.flv', '.mov', '.mkv'].some((e) => l.endsWith(e))) return 'video';
  if (l.endsWith('.gbz')) return 'gbz';
  return null;
}

/** Chromium 이 자체 디코딩 가능한 동영상 확장자인가 */
export function isBrowserVideo(nameOrPath: string): boolean {
  const l = nameOrPath.toLowerCase();
  return BROWSER_VID_EXTS.some((e) => l.endsWith(e));
}

/** 파일 경로 → media:// URL (동영상 시킹을 위해 range 지원 프로토콜 사용) */
export function fileUrl(absPath: string): string {
  return 'media://file/' + encodeURIComponent(absPath);
}

function canvasToBlob(c: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) =>
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/jpeg', 0.85),
  );
}

function drawFit(src: CanvasImageSource, w: number, h: number, box: number): HTMLCanvasElement {
  const scale = Math.min(box / w, box / h, 1);
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, cw, ch);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, cw, ch);
  return c;
}

async function imageThumb(url: string, box: number): Promise<Blob> {
  const img = new Image();
  // media:// 는 cross-origin 이므로 CORS 모드로 로딩해야 캔버스가 taint 되지 않는다 (toBlob 가능)
  img.crossOrigin = 'anonymous';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('image load failed'));
    img.src = url;
  });
  return canvasToBlob(drawFit(img, img.naturalWidth, img.naturalHeight, box));
}

async function videoThumb(url: string, box: number): Promise<Blob> {
  const v = document.createElement('video');
  v.crossOrigin = 'anonymous';
  v.muted = true;
  v.preload = 'auto';
  v.playsInline = true;
  try {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('video timeout')), 10000);
      v.onloadeddata = () => { clearTimeout(t); resolve(); };
      v.onerror = () => { clearTimeout(t); reject(new Error('video error')); };
      v.src = url;
    });
    const target = Math.min(1, (v.duration || 1) * 0.1);
    if (target > 0 && isFinite(target)) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 4000);
        v.onseeked = () => { clearTimeout(t); resolve(); };
        v.currentTime = target;
      });
    }
    return await canvasToBlob(drawFit(v, v.videoWidth, v.videoHeight, box));
  } finally {
    v.removeAttribute('src');
    v.load();
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result);
      resolve(s.slice(s.indexOf(',') + 1));
    };
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

export async function loadThumbnails(
  folder: FolderEntry,
  list: MediaFile[],
  thumbSize: number,
  onUpdate: (name: string, url: string | null) => void,
  isCancelled: () => boolean,
  onBatchReady?: (readyMap: Record<string, string>) => void,
): Promise<void> {
  const dirPath = folder.path;
  let ready: Record<string, string> = {};
  let canWrite = true;
  try {
    const res = await window.api.checkThumbs(dirPath, thumbSize, list);
    ready = res.ready || {};
  } catch {
    canWrite = false;
  }
  // 캐시 히트분은 파일마다 갱신하지 않고 한 번에 반영한다
  if (onBatchReady && Object.keys(ready).length > 0 && !isCancelled()) onBatchReady(ready);

  const process = async (m: MediaFile) => {
    if (isCancelled()) return;
    // 방어: 5분 초과 동영상은 썸네일을 만들지 않는다 (기존 캐시 URL도 무시)
    if (m.kind === 'video' && m.unsupportedLong) {
      if (!isCancelled()) onUpdate(m.name, null);
      return;
    }
    if (ready[m.name]) {
      if (!onBatchReady) onUpdate(m.name, ready[m.name]);
      return;
    }
    try {
      // Chromium 이 못 읽는 포맷(avi/wmv/flv/mkv 등)은 메인 프로세스의 ffmpeg 로 썸네일 추출
      if (m.kind === 'video' && !isBrowserVideo(m.name)) {
        const thumbUrl = await window.api.videoThumb(dirPath, m.name, thumbSize, { size: m.size, mod: m.mod });
        if (!isCancelled()) onUpdate(m.name, thumbUrl);
        return;
      }
      let blob: Blob;
      if (m.kind === 'gbz') {
        const cover = await window.api.gbzThumb(dirPath, m.name, thumbSize, { size: m.size, mod: m.mod });
        if (isCancelled()) return;
        if (typeof cover === 'string') {
          onUpdate(m.name, cover);
          return;
        }
        const url = URL.createObjectURL(new Blob([cover.bytes], { type: cover.mime }));
        try {
          blob = await imageThumb(url, thumbSize);
        } finally {
          URL.revokeObjectURL(url);
        }
      } else {
        const url = fileUrl(m.path);
        blob = m.kind === 'image' ? await imageThumb(url, thumbSize) : await videoThumb(url, thumbSize);
      }
      if (isCancelled()) return;
      let displayUrl: string;
      if (canWrite) {
        try {
          const b64 = await blobToBase64(blob);
          if (isCancelled()) return;
          displayUrl = await window.api.saveThumb(dirPath, m.name, b64, thumbSize, { size: m.size, mod: m.mod });
        } catch {
          if (isCancelled()) return;
          canWrite = false;
          displayUrl = URL.createObjectURL(blob);
        }
      } else {
        displayUrl = URL.createObjectURL(blob);
      }
      if (!isCancelled()) onUpdate(m.name, displayUrl);
    } catch {
      if (isCancelled()) return;
      if (m.kind === 'video' && isBrowserVideo(m.name) && canWrite) {
        try {
          const thumb = await window.api.videoThumb(dirPath, m.name, thumbSize, { size: m.size, mod: m.mod });
          if (!isCancelled()) onUpdate(m.name, thumb);
          return;
        } catch { /* 미리보기 실패로 표시 */ }
      }
      if (!isCancelled()) onUpdate(m.name, m.kind === 'image' ? fileUrl(m.path) : null);
    }
  };

  let next = 0;
  const worker = async () => {
    while (next < list.length && !isCancelled()) {
      const m = list[next++];
      await process(m);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

export async function deleteMediaFile(folder: FolderEntry, item: MediaFile): Promise<void> {
  await window.api.deleteMedia(folder.path, item);
}

/** 드래그 정렬 결과를 폴더의 .dv_order.json 에 저장 */
export async function saveFileOrder(folderPath: string, names: string[]): Promise<void> {
  await window.api.setFileOrder(folderPath, names);
}

export async function moveMediaFile(src: FolderEntry, dst: FolderEntry, item: MediaFile): Promise<void> {
  await window.api.moveMedia(src.path, dst.path, item);
}

export async function clearThumbnails(folder: FolderEntry): Promise<void> {
  if (!await window.api.clearThumbs(folder.path)) throw new Error(folder.path);
}
