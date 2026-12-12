import { useCallback, useEffect, useRef, useState } from 'react';
import Header from './components/Header';
import FolderPane from './components/FolderPane';
import ThumbGrid from './components/ThumbGrid';
import FullViewer from './components/FullViewer';
import {
  clearThumbnails,
  deleteMediaFile,
  loadThumbnails,
  moveMediaFile,
  type FolderEntry,
  type MediaFile,
} from './lib/media';
import { loadAllSettings, saveSetting, type ViewMode } from './lib/storage';

export default function App() {
  const [thumbSize, setThumbSize] = useState<number>(170);
  const [reloadToken, setReloadToken] = useState(0);
  const [viewMode, setViewMode] = useState<ViewMode>('auto');
  const [rootName, setRootName] = useState<string>('');
  const [rootPath, setRootPath] = useState<string>('');
  const [folders, setFolders] = useState<FolderEntry[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [media, setMedia] = useState<MediaFile[]>([]);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [exited, setExited] = useState(false);
  const [notice, setNotice] = useState('');
  const settingsLoaded = useRef(false);

  const applyRoot = useCallback(
    (rootPathValue: string, name: string, list: FolderEntry[], settings?: Record<string, any>) => {
      setRootPath(rootPathValue);
      setRootName(name);
      setFolders(list);
      const remembered = settings?.['lastFolder:' + rootPathValue];
      const pick = list.find((f) => f.id === remembered) ?? list[0] ?? null;
      setSelectedId(pick ? pick.id : null);
      setMedia([]);
      setViewerIndex(null);
    },
    [],
  );

  // 시작: 설정 로드 + 마지막 폴더 복원
  useEffect(() => {
    (async () => {
      const s = await loadAllSettings();
      settingsLoaded.current = true;
      if (typeof s.thumbSize === 'number') setThumbSize(s.thumbSize);
      if (s.viewMode) setViewMode(s.viewMode as ViewMode);
      const lastRoot: string | undefined = s.lastRootPath;
      if (lastRoot) {
        try {
          const res = await window.api.listRoot(lastRoot);
          if (res) applyRoot(res.rootPath, res.rootName, res.folders, s);
        } catch { /* 폴더가 없으면 빈 화면 */ }
      }
    })();
  }, [applyRoot]);

  useEffect(() => { if (settingsLoaded.current) saveSetting('thumbSize', thumbSize); }, [thumbSize]);
  useEffect(() => { if (settingsLoaded.current) saveSetting('viewMode', viewMode); }, [viewMode]);

  useEffect(() => {
    const h = (e: MouseEvent) => {
      if ((window as any).__fvJustExited && Date.now() - (window as any).__fvJustExited < 1000) e.preventDefault();
    };
    window.addEventListener('contextmenu', h);
    return () => window.removeEventListener('contextmenu', h);
  }, []);
  const loadRootFromPath = useCallback(
    async (pathValue: string) => {
      try {
        const res = await window.api.listRoot(pathValue);
        if (!res) throw new Error('no root');
        applyRoot(res.rootPath, res.rootName, res.folders);
        setNotice('');
        saveSetting('lastRootPath', res.rootPath);
      } catch (e) {
        setNotice('폴더를 읽을 수 없습니다. 다시 Open 해주세요.');
        console.error(e);
      }
    },
    [applyRoot],
  );

  const handleOpen = async () => {
    const res = await window.api.openFolder(rootPath || null);
    if (!res) return;
    const s = await loadAllSettings().catch(() => ({} as Record<string, any>));
    applyRoot(res.rootPath, res.rootName, res.folders, s);
    saveSetting('lastRootPath', res.rootPath);
    setNotice('');
  };

  const reopenLast = async () => { if (rootPath) await loadRootFromPath(rootPath); };

  const handleResetThumbs = useCallback(async () => {
    await Promise.all(folders.map((f) => clearThumbnails(f)));
    setReloadToken((x) => x + 1);
  }, [folders]);

  const handleDeleteMedia = useCallback(
    async (index: number) => {
      const item = media[index];
      const folder = folders.find((f) => f.id === selectedId);
      if (!item || !folder) return;
      try { await deleteMediaFile(folder, item.name); } catch (e) { console.error('delete failed', e); }
      setMedia((prev) => prev.filter((_, i) => i !== index));
    },
    [media, folders, selectedId],
  );

  const handleMoveMedia = useCallback(
    async (targetFolderId: string, index: number) => {
      if (targetFolderId === selectedId) return;
      const item = media[index];
      const srcFolder = folders.find((f) => f.id === selectedId);
      const dstFolder = folders.find((f) => f.id === targetFolderId);
      if (!item || !srcFolder || !dstFolder) return;
      try {
        await moveMediaFile(srcFolder, dstFolder, item.name);
        setMedia((prev) => prev.filter((_, i) => i !== index));
      } catch (e) { console.error('move failed', e); }
    },
    [media, folders, selectedId],
  );

  const selectFolder = (id: string) => {
    setSelectedId(id);
    if (rootPath) saveSetting('lastFolder:' + rootPath, id);
  };
  // 선택 폴더의 미디어 + 썸네일 (캐시 우선)
  useEffect(() => {
    const folder = folders.find((f) => f.id === selectedId);
    if (!folder) {
      setMedia([]);
      setProgress({ done: 0, total: 0 });
      return;
    }
    let cancelled = false;
    const objectUrls: string[] = [];
    (async () => {
      let list: MediaFile[] = [];
      try { list = await window.api.listMedia(folder.path); } catch (e) { console.error(e); return; }
      if (cancelled) return;
      const pending = list.map((m) => ({ ...m, state: 'pending' as const }));
      setMedia(pending);
      setProgress({ done: 0, total: pending.length });
      let done = 0;
      await loadThumbnails(
        folder,
        pending,
        thumbSize,
        (name, url) => {
          if (cancelled) return;
          if (url && url.startsWith('blob:')) objectUrls.push(url);
          done++;
          setProgress({ done, total: pending.length });
          setMedia((prev) =>
            prev.map((m) => (m.name === name ? { ...m, thumbUrl: url ?? undefined, state: url ? ('ready' as const) : ('error' as const) } : m)),
          );
        },
        () => cancelled,
      );
    })();
    return () => {
      cancelled = true;
      objectUrls.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [folders, selectedId, thumbSize, reloadToken]);

  const handleExit = () => {
    window.api.quit();
    setTimeout(() => setExited(true), 150);
  };

  const closeViewer = useCallback(() => setViewerIndex(null), []);

  // 변환으로 파일이 .mp4 로 교체됨: 목록 항목을 새 경로/이름으로 갱신하고 썸네일 재생성
  const handleConverted = useCallback(
    (oldPath: string, newPath: string) => {
      const newName = newPath.split(/[\\/]/).pop() || newPath;
      setMedia((prev) =>
        prev.map((m) =>
          m.path === oldPath ? { ...m, path: newPath, name: newName, thumbUrl: undefined, state: 'pending' as const } : m,
        ),
      );
      // 새 이름으로 썸네일 생성 (폴더 정보는 경로에서 도출)
      const folderPath = newPath.slice(0, newPath.length - newName.length).replace(/[\\/]+$/, '');
      if (!folderPath) return;
      const entry: MediaFile = {
        name: newName, kind: 'video', path: newPath, size: 0, mod: 0,
        thumbPath: '', state: 'pending',
      };
      loadThumbnails({ id: folderPath, name: '', path: folderPath }, [entry], thumbSize, (name, url) => {
        setMedia((prev) => prev.map((m) => (m.name === name ? { ...m, thumbUrl: url ?? undefined, state: url ? ('ready' as const) : ('error' as const) } : m)));
      }, () => false).catch(() => {});
    },
    [thumbSize],
  );

  if (exited) {
    return (
      <div className="h-screen flex flex-col items-center justify-center gap-4 bg-slate-950 text-slate-300">
        <h1 className="text-2xl font-bold text-white">Dental Viewer</h1>
        <p>프로그램이 종료되었습니다.</p>
        <button onClick={() => setExited(false)} className="px-5 py-2 rounded-md bg-cyan-600 text-white hover:bg-cyan-500">
          다시 시작
        </button>
      </div>
    );
  }

  const selected = folders.find((f) => f.id === selectedId);
  return (
    <div className="h-screen flex flex-col bg-slate-950 text-slate-100">
      <Header
        thumbSize={thumbSize}
        onThumbSize={setThumbSize}
        viewMode={viewMode}
        onViewMode={setViewMode}
        onOpen={handleOpen}
        onExit={handleExit}
        onResetThumbs={handleResetThumbs}
        rootName={rootName}
      />

      {folders.length === 0 ? (
        <main className="flex-1 flex items-center justify-center">
          <div className="text-center max-w-md px-6">
            <div className="mx-auto mb-5 w-20 h-20 rounded-2xl bg-slate-900 border border-slate-700 flex items-center justify-center">
              <svg viewBox="0 0 24 24" className="w-10 h-10 text-cyan-400" fill="none" stroke="currentColor" strokeWidth="1.6">
                <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
              </svg>
            </div>
            <h2 className="text-xl font-semibold text-white mb-2">폴더를 열어 시작하세요</h2>
            <p className="text-sm text-slate-400 mb-6">상단의 Open 으로 폴더를 선택하면 서브폴더의 JPG / MP4 파일을 썸네일로 볼 수 있습니다.</p>
            <div className="flex flex-col items-center gap-3">
              <button onClick={handleOpen} className="px-6 py-2.5 rounded-md bg-cyan-600 hover:bg-cyan-500 text-white font-medium">
                Open Folder
              </button>
              {rootPath && (
                <button onClick={reopenLast} className="px-6 py-2.5 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm">
                  이전 폴더 다시 열기: <b className="text-cyan-300">{rootName}</b>
                </button>
              )}
              {notice && <p className="text-sm text-red-400">{notice}</p>}
            </div>
          </div>
        </main>
      ) : (
        <div className="flex-1 flex min-h-0">
          <FolderPane folders={folders} selectedId={selectedId} onSelect={selectFolder} onDropFile={handleMoveMedia} />
          <main className="flex-1 min-w-0 flex flex-col">
            <div className="flex-1 overflow-auto">
              {media.length === 0 && selected ? (
                <div className="h-full flex items-center justify-center text-slate-500 text-sm">이 폴더에는 JPG / MP4 파일이 없습니다.</div>
              ) : (
                <ThumbGrid media={media} size={thumbSize} onOpen={setViewerIndex} onDelete={handleDeleteMedia} />
              )}
            </div>
            <footer className="h-8 shrink-0 flex items-center gap-4 px-4 text-xs text-slate-400 bg-slate-900 border-t border-slate-800">
              <span>{selected?.name}</span>
              <span>{media.length} files</span>
              {progress.total > 0 && progress.done < progress.total && (
                <span className="text-cyan-300">썸네일 처리 중… {progress.done}/{progress.total}</span>
              )}
              <span className="ml-auto">Thumbnail {thumbSize}px</span>
            </footer>
          </main>
        </div>
      )}

      {viewerIndex !== null && media[viewerIndex] && (
        <FullViewer key={media[viewerIndex].name} items={media} index={viewerIndex} mode={viewMode} onIndex={setViewerIndex} onExit={closeViewer} onConverted={handleConverted} />
      )}
    </div>
  );
}
