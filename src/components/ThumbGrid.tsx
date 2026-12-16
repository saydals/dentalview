import { useEffect, useRef, useState } from 'react';
import type { MediaFile } from '../lib/media';

interface Props {
  media: MediaFile[];
  size: number;
  onOpen: (index: number) => void;
  onDelete?: (item: MediaFile) => Promise<void> | void;
  /** 같은 폴더 내 드래그 정렬: draggedIndex 를 targetIndex 앞에 끼워넣기 */
  onReorder?: (draggedIndex: number, targetIndex: number) => void;
  /** GBZ 병합 모드: 선택 순서대로 번호가 부여된 파일명 목록 */
  gbzMergeSelection?: string[] | null;
  /** GBZ 병합 모드에서 썸네일 클릭/더블클릭 처리 */
  onGbzMergeClick?: (index: number) => void;
  onGbzMergeDoubleClick?: (index: number) => void;
  /** GBZ 풀기 모드에서 GBZ 클릭 처리 */
  onGbzExtractClick?: (index: number) => void;
  /** GBZ 모드 안내 메시지 */
  gbzNotice?: string;
}

export default function ThumbGrid({ media, size, onOpen, onDelete, onReorder, gbzMergeSelection, onGbzMergeClick, onGbzMergeDoubleClick, onGbzExtractClick, gbzNotice }: Props) {
  const [longNotice, setLongNotice] = useState<string | null>(null);
  const [confirmItem, setConfirmItem] = useState<MediaFile | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const pressedRef = useRef<number | null>(null);

  useEffect(() => {
    const h = (e: MouseEvent) => e.preventDefault();
    window.addEventListener('contextmenu', h);
    return () => {
      window.removeEventListener('contextmenu', h);
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  const startPress = (i: number) => {
    if (!onDelete) return;
    pressedRef.current = i;
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      if (pressedRef.current === i) setConfirmItem(media[i]);
      timerRef.current = null;
    }, 1000);
  };

  const cancelPress = () => {
    pressedRef.current = null;
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const handleConfirm = async () => {
    if (confirmItem === null || !onDelete) return;
    setDeleting(true);
    try {
      await onDelete(confirmItem);
    } finally {
      setDeleting(false);
      setConfirmItem(null);
    }
  };

  const gbzMergeMode = gbzMergeSelection !== null && gbzMergeSelection !== undefined;
  const gbzExtractMode = !!onGbzExtractClick;

  return (
    <>
      {gbzNotice && (
        <div className="px-4 pt-3">
          <div className="rounded-lg bg-orange-600/20 border border-orange-500/60 text-orange-200 px-4 py-2.5 text-sm">
            {gbzNotice}
          </div>
        </div>
      )}
      <div
        className="p-4 grid gap-4 content-start"
        style={{ gridTemplateColumns: `repeat(auto-fill, ${size}px)` }}
      >
        {media.map((m, i) => {
          const seq = gbzMergeMode ? gbzMergeSelection!.indexOf(m.name) : -1;
          return (
          <button
            key={m.name}
            draggable={!gbzMergeMode && !gbzExtractMode}
            onClick={() => {
              if (m.kind === 'video' && m.unsupportedLong) { setLongNotice(m.name); return; }
              if (gbzMergeMode) { onGbzMergeClick?.(i); return; }
              if (gbzExtractMode) { onGbzExtractClick?.(i); return; }
            }}
            onDoubleClick={() => {
              if (m.kind === 'video' && m.unsupportedLong) { setLongNotice(m.name); return; }
              if (gbzMergeMode) { onGbzMergeDoubleClick?.(i); return; }
              if (gbzExtractMode) return;
              onOpen(i);
            }}
            onDragStart={(e) => {
              e.dataTransfer.setData('application/x-dv-media', m.path);
              e.dataTransfer.effectAllowed = 'move';
              setDraggingIndex(i);
            }}
            onDragEnd={() => { setDraggingIndex(null); setDragOverIndex(null); }}
            onDragOver={(e) => {
              if (draggingIndex === null || draggingIndex === i) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              setDragOverIndex(i);
            }}
            onDragLeave={() => setDragOverIndex((cur) => (cur === i ? null : cur))}
            onDrop={(e) => {
              e.preventDefault();
              setDragOverIndex(null);
              const path = e.dataTransfer.getData('application/x-dv-media');
              const idx = media.findIndex(item => item.path === path);
              if (idx >= 0 && idx !== i) onReorder?.(idx, i);
            }}
            onContextMenu={(e) => e.preventDefault()}
            onPointerDown={(e) => {
              if (e.button === 2) {
                e.preventDefault();
                startPress(i);
              }
            }}
            onPointerUp={cancelPress}
            onPointerLeave={cancelPress}
            onPointerCancel={cancelPress}
            title={m.name}
            className={`group text-left focus:outline-none ${dragOverIndex === i ? 'ring-2 ring-cyan-400 rounded-md' : ''} ${draggingIndex === i ? 'opacity-50' : ''} ${seq >= 0 ? 'ring-2 ring-orange-500 rounded-md' : ''}`}
            style={{ width: size }}
          >
            <div
              className="relative rounded-md overflow-hidden bg-slate-800 ring-1 ring-slate-700 group-hover:ring-2 group-hover:ring-cyan-400 group-focus-visible:ring-2 group-focus-visible:ring-cyan-400 flex items-center justify-center transition"
              style={{ width: size, height: size }}
            >
              {m.kind === 'video' && m.unsupportedLong ? (
                // 방어: 5분 초과 동영상은 추출 이미지 대신 재생 불가 표시
                <span className="flex flex-col items-center gap-1 text-center px-2">
                  <svg viewBox="0 0 24 24" className="w-8 h-8 text-slate-500" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="10" />
                    <path d="M4.9 4.9l14.2 14.2" />
                  </svg>
                  <span className="text-xs text-slate-400">재생 불가</span>
                </span>
              ) : m.thumbUrl ? (
                <img src={m.thumbUrl} alt={m.name} draggable={false} className="max-w-full max-h-full object-contain" />
              ) : m.state === 'error' ? (
                <span className="text-xs text-slate-500">미리보기 실패</span>
              ) : (
                <div className="w-6 h-6 rounded-full border-2 border-slate-600 border-t-cyan-400 animate-spin" />
              )}
              {seq >= 0 && (
                <span className="absolute top-1.5 left-1.5 z-10 min-w-6 h-6 px-1 rounded-full bg-orange-500 text-white text-xs font-bold flex items-center justify-center">
                  {seq + 1}
                </span>
              )}
              {m.kind === 'gbz' && (
                <span
                  className="absolute bottom-1.5 right-1.5 w-7 h-6 rounded bg-orange-500 text-white flex items-center justify-center shadow"
                  title="GBZ"
                >
                  <svg viewBox="0 0 24 24" className="w-4 h-4 pointer-events-none" fill="currentColor">
                    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
                  </svg>
                </span>
              )}
              {m.kind === 'video' && !m.unsupportedLong && (
                <>
                  <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                    <div className="w-10 h-10 rounded-full bg-black/60 flex items-center justify-center">
                      <svg viewBox="0 0 24 24" className="w-5 h-5 text-white ml-0.5" fill="currentColor">
                        <path d="M8 5v14l11-7z" />
                      </svg>
                    </div>
                  </div>
                  <span className="absolute top-1.5 right-1.5 text-[10px] font-bold bg-cyan-600 text-white rounded px-1.5 py-0.5">
                    {m.name.split('.').pop()?.toUpperCase() || 'VIDEO'}
                  </span>
                </>
              )}
            </div>
          </button>
          );
        })}
      </div>

      {longNotice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setLongNotice(null)}>
          <div className="bg-slate-800 border border-slate-600 rounded-lg p-5 w-80 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <p className="text-white text-sm mb-4">5분이 넘는 동영상은 지원하지 않습니다.</p>
            <p className="text-slate-400 text-xs mb-4 truncate">{longNotice}</p>
            <div className="flex justify-end">
              <button
                onClick={() => setLongNotice(null)}
                className="px-3 py-1.5 rounded bg-slate-700 text-slate-200 text-sm hover:bg-slate-600"
              >
                확인
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmItem !== null && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="bg-slate-800 border border-slate-600 rounded-lg p-5 w-80 shadow-2xl">
            <p className="text-white text-sm mb-4">이 파일을 삭제하시겠습니까?</p>
            <p className="text-slate-400 text-xs mb-4 truncate">{confirmItem.name}</p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setConfirmItem(null)}
                disabled={deleting}
                className="px-3 py-1.5 rounded bg-slate-700 text-slate-200 text-sm hover:bg-slate-600 disabled:opacity-50"
              >
                취소
              </button>
              <button
                onClick={handleConfirm}
                disabled={deleting}
                className="px-3 py-1.5 rounded bg-red-600 text-white text-sm hover:bg-red-500 disabled:opacity-50"
              >
                {deleting ? '삭제 중...' : '확인'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
