import { useEffect, useRef, useState } from 'react';
import type { FolderEntry } from '../lib/media';

interface Props {
  folders: FolderEntry[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onDropFile?: (targetFolderId: string, sourcePath: string) => void;
  /** 폴더 드래그 재정렬: 대상 폴더 바로 앞에 끼워넣기 */
  onReorderFolder?: (draggedId: string, targetId: string) => void;
  startFolderId?: string | null;
  captureFolderId?: string | null;
  onSetStartFolder?: (id: string | null) => void;
  onSetCaptureFolder?: (id: string | null) => void;
}

export default function FolderPane({
  folders, selectedId, onSelect, onDropFile, onReorderFolder,
  startFolderId, captureFolderId, onSetStartFolder, onSetCaptureFolder,
}: Props) {
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [dragFolderId, setDragFolderId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const pressTimer = useRef<number | null>(null);

  // 폴더 재정렬은 포인터 이벤트로 직접 구현한다 (HTML5 드래그는 드래그 중 리렌더링에 취소될 수 있음)
  const folderDragRef = useRef<{ id: string; startX: number; startY: number; active: boolean; pointerId: number } | null>(null);
  const suppressClickRef = useRef(false);

  const folderAtPoint = (x: number, y: number) =>
    document.elementFromPoint(x, y)?.closest('[data-folder-id]')?.getAttribute('data-folder-id') ?? null;

  const onFolderPointerMove = (e: React.PointerEvent) => {
    const d = folderDragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (!d.active) {
      if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < 6) return;
      d.active = true;
      setDragFolderId(d.id);
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    }
    e.preventDefault();
    const over = folderAtPoint(e.clientX, e.clientY);
    setDragOverId((cur) => (cur === over ? cur : over));
  };

  const onFolderPointerUp = (e: React.PointerEvent) => {
    clearPress();
    const d = folderDragRef.current;
    folderDragRef.current = null;
    if (!d || d.pointerId !== e.pointerId) return;
    if (d.active) {
      suppressClickRef.current = true;
      const over = folderAtPoint(e.clientX, e.clientY);
      if (over && over !== d.id) onReorderFolder?.(d.id, over);
    }
    setDragFolderId(null);
    setDragOverId(null);
  };

  const onFolderPointerCancel = () => {
    clearPress();
    folderDragRef.current = null;
    setDragFolderId(null);
    setDragOverId(null);
  };

  const clearPress = () => {
    if (pressTimer.current) { window.clearTimeout(pressTimer.current); pressTimer.current = null; }
  };
  useEffect(() => clearPress, []);

  useEffect(() => {
    if (!menu) return;
    const down = (e: MouseEvent) => {
      const el = e.target as HTMLElement;
      if (!el.closest('[data-folder-menu="1"]')) setMenu(null);
    };
    document.addEventListener('mousedown', down);
    return () => document.removeEventListener('mousedown', down);
  }, [menu]);

  return (
    <aside className="w-60 shrink-0 bg-slate-900/60 border-r border-slate-700 flex flex-col">
      <div className="px-4 py-3 text-lg uppercase tracking-wider text-slate-400 border-b border-slate-800">
        Folders
      </div>
      <ul className="flex-1 overflow-y-auto py-1" onContextMenu={(e) => e.preventDefault()}>
        {folders.length === 0 && <li className="px-4 py-3 text-sm text-slate-500">폴더가 없습니다</li>}
        {folders.map((f) => {
          const active = f.id === selectedId;
          const isStart = startFolderId === f.id;
          const isCapture = captureFolderId === f.id;
          return (
            <li key={f.id}>
              <button
                data-folder-id={f.id}
                draggable={false}
                onClick={() => {
                  if (suppressClickRef.current) { suppressClickRef.current = false; return; }
                  onSelect(f.id);
                }}
                onDragStart={(e) => {
                  // HTML5 드래그는 썸네일 파일 이동에만 사용하고, 폴더 재정렬은 아래 포인터 드래그로 처리한다
                  if (folderDragRef.current?.active) e.preventDefault();
                  e.dataTransfer.setData('application/x-dv-folder', f.id);
                  e.dataTransfer.effectAllowed = 'move';
                }}
                onDragOver={(e) => {
                  const folderDrag = dragFolderId !== null;
                  if (!folderDrag && !onDropFile) return;
                  if (!folderDrag && !e.dataTransfer.types.includes('application/x-dv-media')) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  setDragOverId(f.id);
                }}
                onDragLeave={() => setDragOverId((cur) => (cur === f.id ? null : cur))}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOverId(null);
                  const draggedFolder = e.dataTransfer.getData('application/x-dv-folder');
                  if (draggedFolder) {
                    if (draggedFolder !== f.id) onReorderFolder?.(draggedFolder, f.id);
                    return;
                  }
                  if (!onDropFile) return;
                  const source = e.dataTransfer.getData('application/x-dv-media');
                  if (source) onDropFile(f.id, source);
                }}
                onContextMenu={(e) => e.preventDefault()}
                onPointerDown={(e) => {
                  if (e.button === 0) {
                    folderDragRef.current = { id: f.id, startX: e.clientX, startY: e.clientY, active: false, pointerId: e.pointerId };
                    return;
                  }
                  if (e.button !== 2) return;
                  e.preventDefault();
                  const x = e.clientX, y = e.clientY;
                  clearPress();
                  pressTimer.current = window.setTimeout(() => {
                    pressTimer.current = null;
                    setMenu({ id: f.id, x, y });
                  }, 500);
                }}
                onPointerMove={onFolderPointerMove}
                onPointerUp={onFolderPointerUp}
                onPointerLeave={() => {
                  if (!folderDragRef.current?.active) clearPress();
                }}
                onPointerCancel={onFolderPointerCancel}
                title={f.name}
                className={`w-full flex items-center gap-2 px-4 py-2.5 text-left text-xl border-l-4 transition-colors ${
                  active
                    ? 'bg-cyan-600/20 border-cyan-400 text-white'
                    : 'border-transparent text-slate-300 hover:bg-slate-800'
                } select-none [-webkit-user-drag:none] ${dragOverId === f.id ? 'ring-2 ring-cyan-400' : ''} ${dragFolderId === f.id ? 'opacity-50' : ''}`}
              >
                <svg
                  className={`w-6 h-6 shrink-0 pointer-events-none ${active ? 'text-cyan-300' : 'text-slate-500'}`}
                  viewBox="0 0 24 24"
                  fill="currentColor"
                >
                  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
                </svg>
                <span className="truncate">{f.name}</span>
                {(isStart || isCapture) && (
                  <span className="ml-auto flex shrink-0 items-center gap-1.5" aria-hidden="true">
                    {isStart && <span className="h-3 w-3 rounded-full bg-amber-500" title="시작 폴더" />}
                    {isCapture && <span className="h-3 w-3 rounded-full bg-cyan-600" title="캡쳐 폴더" />}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>

      {menu && (
        <div
          data-folder-menu="1"
          className="fixed z-50 flex flex-col gap-1 rounded-xl border border-slate-600 bg-slate-800 p-2 shadow-2xl"
          style={{
            left: Math.min(menu.x, window.innerWidth - 196),
            top: Math.min(menu.y, window.innerHeight - 140),
          }}
        >
          <button
            onClick={() => { onSetStartFolder?.(startFolderId === menu.id ? null : menu.id); setMenu(null); }}
            className={`rounded-lg px-4 py-2 text-left text-xl transition-colors ${
              startFolderId === menu.id ? 'bg-amber-600/30 text-amber-300' : 'text-slate-200 hover:bg-slate-700'
            }`}
          >
            시작 {startFolderId === menu.id ? '✓' : ''}
          </button>
          <button
            onClick={() => { onSetCaptureFolder?.(captureFolderId === menu.id ? null : menu.id); setMenu(null); }}
            className={`rounded-lg px-4 py-2 text-left text-xl transition-colors ${
              captureFolderId === menu.id ? 'bg-cyan-600/30 text-cyan-300' : 'text-slate-200 hover:bg-slate-700'
            }`}
          >
            캡쳐 {captureFolderId === menu.id ? '✓' : ''}
          </button>
        </div>
      )}
    </aside>
  );
}
