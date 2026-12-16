export {};

export type MediaKind = 'image' | 'video' | 'gbz';

export interface FolderEntry {
  id: string;
  name: string;
  path: string;
  isRoot?: boolean;
}

export interface MediaFile {
  name: string;
  kind: MediaKind;
  path: string;
  size: number;
  mod: number;
  thumbPath: string;
  thumbUrl?: string;
  state: 'pending' | 'ready' | 'error';
  /** 동영상 전용: 재생 시간(초). 판정 실패 시 undefined */
  duration?: number;
  /** 동영상 전용: 5분 초과라 재생 불가 */
  unsupportedLong?: boolean;
}

export interface OpenFolderResult {
  rootPath: string;
  rootName: string;
  folders: FolderEntry[];
}

export interface CaptureRect { x: number; y: number; width: number; height: number; }
export interface CaptureResult { filePath: string; fileName: string; dir: string; }

export interface OptimizeProgress {
  phase: 'converting' | 'done';
  current?: number;
  total: number;
  name?: string;
  pct?: number;
  done?: number;
  skipped?: number;
  cancelled?: boolean;
  failedFiles?: string[];
}
export interface OptimizeResult {
  ok: boolean;
  total: number;
  done: number;
  skipped: number;
  cancelled: boolean;
  failedFiles: string[];
}

export interface GbzEntry {
  name: string;
  kind: 'image' | 'video' | 'gbz';
  size: number;
  mod: number;
}

export interface DentalApi {
  openFolder(startPath?: string | null): Promise<OpenFolderResult | null>;
  listRoot(rootPath: string): Promise<OpenFolderResult | null>;
  listMedia(dirPath: string, thumbSize?: number): Promise<MediaFile[]>;
  setFileOrder(dirPath: string, names: string[]): Promise<boolean>;
  checkThumbs(dirPath: string, thumbSize: number, list: MediaFile[]): Promise<{ ready: Record<string, string>; sameOpt: boolean }>;
  saveThumb(dirPath: string, name: string, base64: string, thumbSize: number, meta: { size: number; mod: number }): Promise<string>;
  videoThumb(dirPath: string, name: string, thumbSize: number, meta: { size: number; mod: number }): Promise<string>;
  ensurePlayable(filePath: string, id: string): Promise<string>;
  onConvertProgress(cb: (data: { filePath: string; pct: number; id: string }) => void): () => void;
  cancelConvert(id: string): Promise<boolean>;
  optimizeFolder(dirPath: string): Promise<OptimizeResult>;
  cancelOptimize(): Promise<boolean>;
  onOptimizeProgress(cb: (data: OptimizeProgress) => void): () => void;
  deleteMedia(dirPath: string, item: MediaFile): Promise<boolean>;
  gbzMerge(dirPath: string, items: MediaFile[], keepOriginals: boolean): Promise<{ fileName: string; filePath: string; failedDeletes: string[] }>;
  gbzExtract(dirPath: string, item: MediaFile): Promise<{ extracted: string[] }>;
  gbzList(gbzPath: string): Promise<GbzEntry[]>;
  gbzExtractEntry(gbzPath: string, entryName: string): Promise<string>;
  gbzThumb(dirPath: string, name: string, thumbSize: number, meta: { size: number; mod: number }): Promise<string | { bytes: Uint8Array<ArrayBuffer>; mime: string }>;
  moveMedia(srcDir: string, dstDir: string, item: MediaFile): Promise<boolean>;
  clearThumbs(dirPath: string): Promise<boolean>;
  getSettings(): Promise<Record<string, any>>;
  setSetting(key: string, value: any): Promise<boolean>;
  quit(): Promise<void>;
  startCapture(dir: string): Promise<{ ok: boolean; error?: string }>;
  startViewerCapture(dir: string, rect: CaptureRect): Promise<{ ok: boolean; error?: string }>;
  getCaptureScreenshot(): Promise<string>;
  confirmCapture(rect: CaptureRect): Promise<{ ok: boolean; filePath?: string; fileName?: string; error?: string }>;
  cancelCapture(): Promise<boolean>;
  onCaptureSaved(cb: (result: CaptureResult) => void): () => void;
  getWindowState(): Promise<{ fullscreen: boolean }>;
  toggleFullscreen(): Promise<{ fullscreen: boolean }>;
  minimizeWindow(): Promise<boolean>;
  getUiZoom(): Promise<number>;
  setUiZoom(value: number): Promise<number>;
  onWindowStateChanged(cb: (state: { fullscreen: boolean }) => void): () => void;
}

declare global {
  interface Window {
    api: DentalApi;
  }
}
