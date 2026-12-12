export {};

export type MediaKind = 'image' | 'video';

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
}

export interface OpenFolderResult {
  rootPath: string;
  rootName: string;
  folders: FolderEntry[];
}

export interface DentalApi {
  openFolder(startPath?: string | null): Promise<OpenFolderResult | null>;
  listRoot(rootPath: string): Promise<OpenFolderResult | null>;
  listMedia(dirPath: string): Promise<MediaFile[]>;
  checkThumbs(dirPath: string, thumbSize: number, list: MediaFile[]): Promise<{ ready: Record<string, string>; sameOpt: boolean }>;
  saveThumb(dirPath: string, name: string, base64: string, thumbSize: number, meta: { size: number; mod: number }): Promise<string>;
  videoThumb(dirPath: string, name: string, thumbSize: number, meta: { size: number; mod: number }): Promise<string>;
  ensurePlayable(filePath: string): Promise<string>;
  deleteMedia(dirPath: string, name: string): Promise<boolean>;
  moveMedia(srcDir: string, dstDir: string, name: string): Promise<boolean>;
  clearThumbs(dirPath: string): Promise<boolean>;
  getSettings(): Promise<Record<string, any>>;
  setSetting(key: string, value: any): Promise<boolean>;
  quit(): Promise<void>;
  getWindowState(): Promise<{ fullscreen: boolean }>;
  toggleFullscreen(): Promise<{ fullscreen: boolean }>;
  onWindowStateChanged(cb: (state: { fullscreen: boolean }) => void): () => void;
}

declare global {
  interface Window {
    api: DentalApi;
  }
}
