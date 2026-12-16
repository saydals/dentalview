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
  saveFileOrder,
  type FolderEntry,
  type MediaFile,
} from './lib/media';
import type { OptimizeProgress } from './electron';
import { loadAllSettings, saveSetting, type ViewMode } from './lib/storage';

export default function App() {
  const [thumbSize, setThumbSize] = useState<number>(170);
  const [reloadToken, setReloadToken] = useState(0);
  const [viewMode, setViewMode] = useState<ViewMode>('auto');
  const [defaultPen, setDefaultPen] = useState<'red' | 'yellow' | 'blue' | 'arrow'>('red');
  const [defaultArrowColor, setDefaultArrowColor] = useState<'red' | 'yellow' | 'blue'>('red');
  const [rootName, setRootName] = useState<string>('');
  const [rootPath, setRootPath] = useState<string>('');
  const [folders, setFolders] = useState<FolderEntry[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [media, setMedia] = useState<MediaFile[]>([]);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [viewerPath, setViewerPath] = useState<string | null>(null);
  const viewerIndex = viewerPath === null ? -1 : media.findIndex(m => m.path === viewerPath);
  const setViewerIndex = useCallback((index: number) => setViewerPath(media[index]?.path ?? null), [media]);
  const [notice, setNotice] = useState('');
  const [startFolderId, setStartFolderId] = useState<string | null>(null);
  const [captureFolderId, setCaptureFolderId] = useState<string | null>(null);
  const [captureNotice, setCaptureNotice] = useState('');
  const [optimize, setOptimize] = useState<OptimizeProgress | null>(null);
  const [optimizeRunning, setOptimizeRunning] = useState(false);
  const [optimizeResult, setOptimizeResult] = useState<{ total: number; done: number; failedFiles: string[]; cancelled: boolean } | null>(null);
  const [gbzMode, setGbzMode] = useState<'merge' | 'extract' | null>(null);
  const [gbzSelection, setGbzSelection] = useState<MediaFile[]>([]);
  const [readyPath, setReadyPath] = useState<string | null>(null);
  const [gbzConfirm, setGbzConfirm] = useState(false);
  const [gbzBusy, setGbzBusy] = useState(false);
  const [gbzNotice, setGbzNotice] = useState('');
  const settingsLoaded = useRef(false);
  // 폴더별 세션 캐시: 목록과 썸네일 URL을 메모리에 보관해 다시 들어오면 즉시 표시한다
  const folderCacheRef = useRef<Map<string, { thumbSize: number; items: MediaFile[] }>>(new Map());
  const thumbGeneration = useRef(0);
  const resettingThumbs = useRef(false);
  const [thumbNotice, setThumbNotice] = useState('');

  const applyRoot = useCallback(
    (rootPathValue: string, name: string, list: FolderEntry[], settings?: Record<string, any>) => {
      setReadyPath(null);
      setGbzMode(null);
      setGbzSelection([]);
      setGbzConfirm(false);
      setGbzNotice('');
      setRootPath(rootPathValue);
      setRootName(name);
      // 저장된 폴더 순서 적용 (이름순 기본 정렬 위에 저장 순서를 우선)
      const order: string[] | undefined = settings?.['folderOrder:' + rootPathValue];
      let ordered = list;
      if (Array.isArray(order) && order.length > 0) {
        const rank = new Map(order.map((id, i) => [id, i]));
        ordered = [...list].sort((a, b) => {
          const ra = rank.get(a.id);
          const rb = rank.get(b.id);
          if (ra !== undefined && rb !== undefined) return ra - rb;
          if (ra !== undefined) return -1;
          if (rb !== undefined) return 1;
          return 0; // 목록은 이미 이름순 정렬되어 있어 그 순서를 유지
        });
      }
      setFolders(ordered);
      const startId: string | null = settings?.['startFolder:' + rootPathValue] ?? null;
      const captureId: string | null = settings?.['captureFolder:' + rootPathValue] ?? null;
      setStartFolderId(startId && ordered.some((f) => f.id === startId) ? startId : null);
      setCaptureFolderId(captureId && ordered.some((f) => f.id === captureId) ? captureId : null);
      // 시작 폴더가 있으면 우선 선택, 없으면 기존 '마지막으로 본 폴더' 복원
      const remembered = settings?.['lastFolder:' + rootPathValue];
      const pick =
        ordered.find((f) => f.id === startId) ??
        ordered.find((f) => f.id === remembered) ??
        ordered[0] ??
        null;
      setSelectedId(pick ? pick.id : null);
      setMedia([]);
      setViewerPath(null);
    },
    [],
  );

  const reorderFolder = useCallback(
    (draggedId: string, targetId: string) => {
      setFolders((prev) => {
        const from = prev.findIndex((f) => f.id === draggedId);
        if (from < 0) return prev;
        const without = prev.filter((f) => f.id !== draggedId);
        const at = without.findIndex((f) => f.id === targetId);
        if (at < 0) return prev;
        const next = [...without];
        next.splice(at, 0, prev[from]); // 대상 폴더 바로 앞에 끼워넣기
        if (rootPath) saveSetting('folderOrder:' + rootPath, next.map((f) => f.id));
        return next;
      });
    },
    [rootPath],
  );

  const handleSetStartFolder = useCallback(
    (id: string | null) => {
      setStartFolderId(id);
      if (rootPath) saveSetting('startFolder:' + rootPath, id);
    },
    [rootPath],
  );
  const handleSetCaptureFolder = useCallback(
    (id: string | null) => {
      setCaptureFolderId(id);
      if (rootPath) saveSetting('captureFolder:' + rootPath, id);
    },
    [rootPath],
  );

  // 캡쳐 저장 완료 알림 (메인 → 렌더러): 저장 폴더 미리보기 갱신 + 안내
  // 뷰어 툴바 캡쳐: 헤더 캡쳐와 같은 저장 폴더 우선순위, 뷰어 영역 안에서만 드래그
  const handleViewerCapture = useCallback(
    (rect: { x: number; y: number; width: number; height: number }) => {
      const dir =
        folders.find((f) => f.id === captureFolderId)?.path ??
        folders.find((f) => f.id === selectedId)?.path ??
        null;
      if (dir) window.api.startViewerCapture(dir, rect).then(res => {
        if (!res.ok) window.alert(res.error || '캡쳐 실패');
      }).catch(e => window.alert(String(e)));
    },
    [captureFolderId, folders, selectedId],
  );

  useEffect(() => {
    const off = window.api?.onCaptureSaved?.((res) => {
      setCaptureNotice(`캡쳐 저장: ${res.filePath}`);
      window.setTimeout(() => setCaptureNotice(''), 4000);
      if (res.dir === folders.find((f) => f.id === selectedId)?.path) setReloadToken((x) => x + 1);
    });
    return () => { off?.(); };
  }, [folders, selectedId]);

  useEffect(() => {
    const failed = () => setNotice('설정을 저장하지 못했습니다. 저장 공간과 폴더 권한을 확인하세요.');
    window.addEventListener('settings-write-failed', failed);
    return () => window.removeEventListener('settings-write-failed', failed);
  }, []);

  // 시작: 설정 로드 + 마지막 폴더 복원
  useEffect(() => {
    (async () => {
      const s = await loadAllSettings();
      settingsLoaded.current = true;
      if (Number.isInteger(s.thumbSize) && s.thumbSize >= 16 && s.thumbSize <= 2048) setThumbSize(s.thumbSize);
      if (['original', 'auto', 'fit-width', 'fit-height'].includes(s.viewMode)) setViewMode(s.viewMode as ViewMode);
      if (s.defaultPen === 'red' || s.defaultPen === 'yellow' || s.defaultPen === 'blue' || s.defaultPen === 'arrow') setDefaultPen(s.defaultPen);
      if (s.defaultArrowColor === 'red' || s.defaultArrowColor === 'yellow' || s.defaultArrowColor === 'blue') setDefaultArrowColor(s.defaultArrowColor);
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
  useEffect(() => { if (settingsLoaded.current) saveSetting('defaultPen', defaultPen); }, [defaultPen]);
  useEffect(() => { if (settingsLoaded.current) saveSetting('defaultArrowColor', defaultArrowColor); }, [defaultArrowColor]);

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

  // ===== GBZ =====
  const exitGbzMode = useCallback(() => {
    setGbzMode(null);
    setGbzSelection([]);
    setGbzConfirm(false);
    setGbzNotice('');
  }, []);

  const startGbzMerge = useCallback(() => {
    setGbzMode('merge');
    setGbzSelection([]);
    setGbzNotice('병합할 파일을 차례대로 선택 하시고 GBZ를 누르세요');
  }, []);

  const startGbzExtract = useCallback(() => {
    setGbzMode('extract');
    setGbzNotice('풀 GBZ 파일을 선택하세요');
  }, []);

  const handleGbzHeader = useCallback(() => {
    // 병합 후보가 2개 이상이면 GBZ 버튼이 선택 완료 신호가 되어 보존/삭제 확인창을 연다
    if (gbzMode === 'merge' && gbzSelection.length >= 2) {
      setGbzConfirm(true);
      return;
    }
    if (gbzMode) exitGbzMode();
  }, [gbzMode, gbzSelection, exitGbzMode]);

  const handleGbzMergeClick = useCallback((index: number) => {
    const item = media[index];
    if (!item) return;
    if (item.kind !== 'image') {
      setGbzNotice(item.kind === 'gbz' ? 'GBZ는 병합할 수 없습니다' : '사진만 선택할 수 있습니다');
      return;
    }
    setGbzSelection((prev) => (prev.some(m => m.path === item.path) ? prev.filter(m => m.path !== item.path) : [...prev, item]));
  }, [media]);

  const handleGbzMergeDoubleClick = useCallback((index: number) => {
    exitGbzMode();
    setViewerIndex(index);
  }, [exitGbzMode, setViewerIndex]);

  const handleGbzExtractClick = useCallback(async (index: number) => {
    const item = media[index];
    const folder = folders.find((f) => f.id === selectedId);
    if (!item || !folder || gbzBusy) return;
    if (item.kind !== 'gbz') {
      setGbzNotice('GBZ 파일을 선택하세요');
      return;
    }
    setGbzBusy(true);
    try {
      await window.api.gbzExtract(folder.path, item);
      setGbzNotice('압축이 풀렸습니다');
      setReloadToken((x) => x + 1);
      exitGbzMode();
    } catch (e) {
      console.error(e);
      setGbzNotice('풀기에 실패했습니다');
    } finally {
      setGbzBusy(false);
    }
  }, [media, folders, selectedId, gbzBusy, exitGbzMode]);

  const handleGbzConfirm = useCallback(async (keepOriginals: boolean) => {
    const folder = folders.find((f) => f.id === selectedId);
    if (!folder || gbzBusy) return;
    setGbzBusy(true);
    try {
      const { failedDeletes } = await window.api.gbzMerge(folder.path, gbzSelection, keepOriginals);
      if (failedDeletes.length) setNotice('병합 완료 · 원본 삭제 실패 ' + failedDeletes.join(', '));
      setReloadToken((x) => x + 1);
      exitGbzMode();
    } catch (e) {
      console.error(e);
      setGbzNotice('병합 실패 · ' + String(e));
      setGbzConfirm(false);
    } finally {
      setGbzBusy(false);
    }
  }, [folders, selectedId, gbzSelection, gbzBusy, exitGbzMode]);

  const handleResetThumbs = useCallback(async () => {
    if (resettingThumbs.current) return;
    resettingThumbs.current = true;
    thumbGeneration.current++;
    setThumbNotice('썸네일 초기화 중…');
    folderCacheRef.current.clear();
    const results = await Promise.allSettled(folders.map(clearThumbnails));
    const failed = folders.filter((_, i) => results[i].status === 'rejected');
    setThumbNotice(failed.length ? '썸네일 초기화 실패 · ' + failed.map(f => f.name).join(', ') : '');
    resettingThumbs.current = false;
    setReloadToken((x) => x + 1);
  }, [folders]);

  // 현재 폴더 동영상 일괄 최적화 (재생 불가 파일만 변환해 .mp4 로 교체, 원본 삭제)
  const handleOptimizeVideos = useCallback(() => {
    const folder = folders.find((f) => f.id === selectedId);
    if (!folder || optimizeRunning) return;
    setOptimizeRunning(true);
    setOptimize({ phase: 'converting', current: 0, total: 0, name: '', pct: 0, done: 0, skipped: 0 });
    window.api
      .optimizeFolder(folder.path)
      .then((res) => {
        if (res.total > 0) setReloadToken((x) => x + 1);
        // 실패가 하나라도 있으면 결과 모달을 유지한다 (전체 성공/취소는 자동 닫기)
        if ((res.failedFiles?.length ?? 0) > 0) {
          setOptimizeResult({ total: res.total, done: res.done, failedFiles: res.failedFiles, cancelled: res.cancelled });
        }
      })
      .catch((e) => { setNotice('최적화 실패 · ' + String(e)); setReloadToken(x => x + 1); })
      .finally(() => {
        setOptimizeRunning(false);
        setOptimize(null);
      });
  }, [folders, selectedId, optimizeRunning]);

  useEffect(() => {
    const off = window.api?.onOptimizeProgress?.((data) => setOptimize(data));
    return () => { off?.(); };
  }, []);

  const handleDeleteMedia = useCallback(
    async (item: MediaFile) => {
      const folder = folders.find(f => f.id === selectedId);
      if (!folder || readyPath !== folder.path) return;
      try {
        await deleteMediaFile(folder, item);
        setMedia(prev => prev.filter(m => m.path !== item.path));
      } catch (e) {
        setNotice('삭제 실패 · ' + String(e));
        setReloadToken(x => x + 1);
      }
    }, [folders, selectedId, readyPath],
  );

  const handleMoveMedia = useCallback(
    async (targetFolderId: string, sourcePath: string) => {
      if (targetFolderId === selectedId) return;
      const item = media.find(m => m.path === sourcePath);
      const srcFolder = folders.find(f => f.id === selectedId);
      const dstFolder = folders.find(f => f.id === targetFolderId);
      if (!item || !srcFolder || !dstFolder || readyPath !== srcFolder.path) return;
      try {
        await moveMediaFile(srcFolder, dstFolder, item);
        setMedia(prev => prev.filter(m => m.path !== item.path));
      } catch (e) {
        setNotice('이동 실패 · ' + String(e));
        setReloadToken(x => x + 1);
      }
    }, [media, folders, selectedId, readyPath],
  );

  // 같은 폴더 내 파일 드래그 정렬: 대상 파일 앞에 끼워넣고 .dv_order.json 에 저장
  const handleReorderMedia = useCallback(
    (draggedIndex: number, targetIndex: number) => {
      const folder = folders.find((f) => f.id === selectedId);
      if (!folder) return;
      setMedia((prev) => {
        if (draggedIndex < 0 || draggedIndex >= prev.length || targetIndex < 0 || targetIndex >= prev.length) return prev;
        const without = prev.filter((_, i) => i !== draggedIndex);
        const at = without.findIndex((m) => m.name === prev[targetIndex].name);
        if (at < 0) return prev;
        const next = [...without];
        next.splice(at, 0, prev[draggedIndex]);
        saveFileOrder(folder.path, next.map((m) => m.name)).catch(e => setNotice('정렬 저장 실패 · ' + String(e)));
        return next;
      });
    },
    [folders, selectedId],
  );

  const selectFolder = (id: string) => {
    if (id === selectedId) return;
    exitGbzMode();
    setViewerPath(null);
    setMedia([]);
    setReadyPath(null);
    setNotice('');
    setSelectedId(id);
    if (rootPath) saveSetting('lastFolder:' + rootPath, id);
  };
  // 선택 폴더의 미디어 + 썸네일 (캐시 우선)
  useEffect(() => {
    if (resettingThumbs.current) return;
    const generation = thumbGeneration.current;
    const folder = folders.find((f) => f.id === selectedId);
    if (!folder) {
      setMedia([]);
      setProgress({ done: 0, total: 0 });
      return;
    }
    let cancelled = false;
    const isCancelled = () => cancelled || generation !== thumbGeneration.current;
    const objectUrls: string[] = [];
    const cacheKey = folder.path + '|' + thumbSize;
    const applyUpdates = (updates: Record<string, string | null>) => {
      setMedia((prev) => {
        if (isCancelled()) return prev;
        const next = prev.map((m) =>
          m.name in updates
            ? { ...m, thumbUrl: updates[m.name] ?? undefined, state: updates[m.name] ? ('ready' as const) : ('error' as const) }
            : m,
        );
        folderCacheRef.current.set(cacheKey, { thumbSize, items: next });
        return next;
      });
    };
    (async () => {
      const cached = folderCacheRef.current.get(cacheKey);
      let list: MediaFile[];
      try {
        list = await window.api.listMedia(folder.path, thumbSize);
      } catch (e) {
        if (!isCancelled()) {
          setMedia([]);
          setViewerPath(null);
          setReadyPath(null);
          setNotice('폴더 조회 실패 · ' + String(e));
        }
        return;
      }
      if (isCancelled()) return;
      setReadyPath(folder.path);
      const prevByName = new Map((cached?.items ?? []).map((m) => [m.name, m]));
      const pending = list.map((m) => {
        const prev = prevByName.get(m.name);
        if (prev && prev.path === m.path && prev.size === m.size && prev.mod === m.mod && prev.thumbUrl) {
          return { ...m, thumbUrl: prev.thumbUrl, state: 'ready' as const };
        }
        return { ...m, thumbUrl: undefined, state: 'pending' as const };
      });
      setViewerPath(current => current && pending.some(m => m.path === current) ? current : null);
      setMedia(pending);
      let done = 0;
      const stillPending = pending.filter((m) => m.state !== 'ready');
      setProgress({ done: 0, total: stillPending.length });
      await loadThumbnails(
        folder,
        stillPending,
        thumbSize,
        (name, url) => {
          if (isCancelled()) return;
          if (url && url.startsWith('blob:')) objectUrls.push(url);
          done++;
          setProgress({ done, total: stillPending.length });
          applyUpdates({ [name]: url });
        },
        isCancelled,
        (readyMap) => {
          if (isCancelled()) return;
          done += Object.keys(readyMap).length;
          setProgress({ done, total: stillPending.length });
          applyUpdates(readyMap);
        },
      );
      if (!isCancelled()) {
        setMedia((prev) => {
          if (!isCancelled()) folderCacheRef.current.set(cacheKey, { thumbSize, items: prev });
          return prev;
        });
      }
    })();
    return () => {
      cancelled = true;
      // 해제할 blob URL은 다음 방문 때 재사용하지 않는다.
      const cached = folderCacheRef.current.get(cacheKey);
      if (cached && objectUrls.length) {
        cached.items = cached.items.map(m => m.thumbUrl?.startsWith('blob:')
          ? { ...m, thumbUrl: undefined, state: 'pending' as const } : m);
      }
      objectUrls.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [folders, selectedId, thumbSize, reloadToken]);

  const handleExit = () => {
    window.api.quit();
  };

  const closeViewer = useCallback(() => setViewerPath(null), []);

  const selected = folders.find((f) => f.id === selectedId);
  const ready = selected != null && readyPath === selected.path;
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
        onCapture={() => {
          const dir =
            folders.find((f) => f.id === captureFolderId)?.path ??
            folders.find((f) => f.id === selectedId)?.path ??
            null;
          if (dir) window.api.startCapture(dir).then(res => {
            if (!res.ok) setNotice(res.error || '캡쳐 실패');
          }).catch(e => setNotice(String(e)));
        }}
        captureDisabled={!captureFolderId && !selectedId}
        onOptimizeVideos={handleOptimizeVideos}
        optimizeDisabled={!ready || optimizeRunning || gbzBusy}
        onGbz={handleGbzHeader}
        gbzDisabled={!ready || gbzBusy}
        gbzActive={gbzMode !== null}
        gbzMergeCount={gbzMode === 'merge' ? gbzSelection.length : 0}
        onGbzMenuAction={(action) => (action === 'merge' ? startGbzMerge() : startGbzExtract())}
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
            <p className="text-sm text-slate-400 mb-6">상단의 Open으로 폴더를 선택하면 JPG, PNG, WebP, BMP, GIF 이미지와 동영상을 썸네일로 볼 수 있습니다.</p>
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
          <FolderPane
            folders={folders}
            selectedId={selectedId}
            onSelect={selectFolder}
            onDropFile={handleMoveMedia}
            onReorderFolder={reorderFolder}
            startFolderId={startFolderId}
            captureFolderId={captureFolderId}
            onSetStartFolder={handleSetStartFolder}
            onSetCaptureFolder={handleSetCaptureFolder}
          />
          <main className="flex-1 min-w-0 flex flex-col">
            {notice && <div role="alert" className="flex justify-between gap-3 px-4 py-2 bg-amber-950 text-amber-100">
              <span className="break-all">{notice}</span>
              <button onClick={() => { setNotice(''); setReloadToken(x => x + 1); }}>새로고침</button>
            </div>}
            <div className="flex-1 overflow-auto">
              {!ready ? <div className="p-4 text-slate-400">{notice ? '' : '목록을 읽는 중…'}</div> : media.length === 0 ? (
                <div className="h-full flex items-center justify-center text-slate-500 text-sm">이 폴더에 표시할 이미지, 동영상 또는 GBZ 파일이 없습니다.</div>
              ) : (
                <ThumbGrid key={selected.path} media={media} size={thumbSize} onOpen={setViewerIndex} onDelete={handleDeleteMedia} onReorder={handleReorderMedia} gbzMergeSelection={gbzMode === 'merge' ? gbzSelection.map(item => item.name) : null} onGbzMergeClick={gbzMode === 'merge' ? handleGbzMergeClick : undefined} onGbzMergeDoubleClick={gbzMode === 'merge' ? handleGbzMergeDoubleClick : undefined} onGbzExtractClick={gbzMode === 'extract' ? handleGbzExtractClick : undefined} gbzNotice={gbzNotice} />
              )}
            </div>
            <footer className="h-8 shrink-0 flex items-center gap-4 px-4 text-xs text-slate-400 bg-slate-900 border-t border-slate-800">
              <span>{selected?.name}</span>
              <span>{media.length} files</span>
              {thumbNotice && <span role="status" title={thumbNotice} className="truncate text-amber-300">{thumbNotice}</span>}
              {captureNotice && <span className="text-cyan-300 truncate max-w-md">{captureNotice}</span>}
              {progress.total > 0 && progress.done < progress.total && (
                <span className="text-cyan-300">썸네일 처리 중… {progress.done}/{progress.total}</span>
              )}
              <span className="ml-auto">Thumbnail {thumbSize}px</span>
            </footer>
          </main>
        </div>
      )}

      {viewerIndex >= 0 && media[viewerIndex] && (
        <FullViewer key={media[viewerIndex].path} items={media} index={viewerIndex} mode={viewMode} onIndex={setViewerIndex} onExit={closeViewer} defaultPen={defaultPen} defaultArrowColor={defaultArrowColor} onSetDefaultPen={setDefaultPen} onSetDefaultArrowColor={setDefaultArrowColor} onViewerCapture={handleViewerCapture} />
      )}

      {optimizeRunning && optimize && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-96 rounded-xl bg-slate-800 border border-slate-600 p-5 shadow-2xl">
            <p className="text-white font-medium mb-1">동영상 최적화 중…</p>
            <p className="text-slate-400 text-sm mb-3 truncate">
              {optimize.total > 0
                ? `${optimize.current ?? 0} / ${optimize.total} · ${optimize.name ?? ''}`
                : '변환 대상을 찾는 중…'}
            </p>
            <div className="h-2.5 rounded-full bg-slate-700 overflow-hidden mb-2">
              <div
                className="h-full bg-sky-500 transition-all duration-300"
                style={{ width: `${optimize.phase === 'converting' && optimize.total ? ((optimize.current ?? 1) - 1 + (optimize.pct ?? 0) / 100) / optimize.total * 100 : 0}%` }}
              />
            </div>
            <p className="text-slate-400 text-xs mb-4">
              {optimize.total > 0
                ? `전체 ${optimize.total}개 중 완료 ${optimize.done ?? 0}개${(optimize.skipped ?? 0) > 0 ? ` · 건너뜀 ${optimize.skipped}개` : ''} · 현재 파일 ${optimize.pct ?? 0}%`
                : '재생할 수 없는 동영상을 확인하고 있습니다.'}
            </p>
            <div className="flex justify-end">
              <button
                onClick={() => window.api.cancelOptimize().catch(() => {})}
                className="px-4 py-1.5 rounded bg-slate-700 text-slate-200 text-sm hover:bg-slate-600"
              >
                취소
              </button>
            </div>
          </div>
        </div>
      )}

      {gbzConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-96 rounded-xl bg-slate-800 border border-slate-600 p-5 shadow-2xl">
            <p className="text-white font-medium mb-1">원본을 보존할까요?</p>
            <p className="text-slate-400 text-sm mb-4">선택한 {gbzSelection.length}개 사진을 GBZ로 병합합니다.</p>
            <div className="flex justify-end gap-2">
              <button onClick={() => setGbzConfirm(false)} disabled={gbzBusy} className="px-4 py-1.5 rounded bg-slate-700 text-slate-200 text-sm hover:bg-slate-600 disabled:opacity-50">취소</button>
              <button onClick={() => handleGbzConfirm(false)} disabled={gbzBusy} className="px-4 py-1.5 rounded bg-red-600 text-white text-sm hover:bg-red-500 disabled:opacity-50">삭제</button>
              <button onClick={() => handleGbzConfirm(true)} disabled={gbzBusy} className="px-4 py-1.5 rounded bg-sky-600 text-white text-sm hover:bg-sky-500 disabled:opacity-50">보존</button>
            </div>
          </div>
        </div>
      )}

      {optimizeResult && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-[28rem] max-w-[90vw] rounded-xl bg-slate-800 border border-slate-600 p-5 shadow-2xl">
            <p className="text-white font-medium mb-1">동영상 최적화 결과</p>
            <p className="text-slate-400 text-sm mb-3">
              전체 {optimizeResult.total}개 중 {optimizeResult.done}개 변환 성공
              {optimizeResult.cancelled ? ' · 도중 취소됨' : ''}
            </p>
            <p className="text-red-400 text-sm font-medium mb-2">
              변환 실패 ({optimizeResult.failedFiles.length}개) — 원본 파일은 그대로 유지되었습니다
            </p>
            <ul className="max-h-64 overflow-y-auto rounded-lg bg-slate-900 border border-slate-700 px-3 py-2 mb-4">
              {optimizeResult.failedFiles.map((name) => (
                <li key={name} className="text-slate-300 text-sm py-1 border-b border-slate-800 last:border-b-0 truncate" title={name}>
                  {name}
                </li>
              ))}
            </ul>
            <div className="flex justify-end">
              <button
                onClick={() => setOptimizeResult(null)}
                className="px-4 py-1.5 rounded bg-sky-600 text-white text-sm hover:bg-sky-500"
              >
                닫기
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
