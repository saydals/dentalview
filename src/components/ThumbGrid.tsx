import { useEffect, useRef, useState } from 'react';
import type { MediaFile } from '../lib/media';

interface Props {
  media: MediaFile[];
  size: number;
  onOpen: (index: number) => void;
  onDelete?: (index: number) => Promise<void> | void;
}

export default function ThumbGrid({ media, size, onOpen, onDelete }: Props) {
  const [confirmIndex, setConfirmIndex] = useState<number | null>(null);
  const [deleting, setDeleting] = useState(false);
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
      if (pressedRef.current === i) setConfirmIndex(i);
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
    if (confirmIndex === null || !onDelete) return;
    setDeleting(true);
    try {
      await onDelete(confirmIndex);
    } finally {
      setDeleting(false);
      setConfirmIndex(null);
    }
  };

  return (
    <>
      <div
        className="p-4 grid gap-4 content-start"
        style={{ gridTemplateColumns: `repeat(auto-fill, ${size}px)` }}
      >
        {media.map((m, i) => (
          <button
            key={m.name}
            draggable
            onDoubleClick={() => onOpen(i)}
            onDragStart={(e) => {
              e.dataTransfer.setData('text/plain', String(i));
              e.dataTransfer.effectAllowed = 'move';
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
            className="group text-left focus:outline-none"
            style={{ width: size }}
          >
            <div
              className="relative rounded-md overflow-hidden bg-slate-800 ring-1 ring-slate-700 group-hover:ring-2 group-hover:ring-cyan-400 group-focus-visible:ring-2 group-focus-visible:ring-cyan-400 flex items-center justify-center transition"
              style={{ width: size, height: size }}
            >
              {m.thumbUrl ? (
                <img src={m.thumbUrl} alt={m.name} draggable={false} className="max-w-full max-h-full object-contain" />
              ) : m.state === 'error' ? (
                <span className="text-xs text-slate-500">미리보기 실패</span>
              ) : (
                <div className="w-6 h-6 rounded-full border-2 border-slate-600 border-t-cyan-400 animate-spin" />
              )}
              {m.kind === 'video' && (
                <>
                  <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                    <div className="w-10 h-10 rounded-full bg-black/60 flex items-center justify-center">
                      <svg viewBox="0 0 24 24" className="w-5 h-5 text-white ml-0.5" fill="currentColor">
                        <path d="M8 5v14l11-7z" />
                      </svg>
                    </div>
                  </div>
                  <span className="absolute top-1.5 right-1.5 text-[10px] font-bold bg-cyan-600 text-white rounded px-1.5 py-0.5">
                    MP4
                  </span>
                </>
              )}
            </div>
          </button>
        ))}
      </div>

      {confirmIndex !== null && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="bg-slate-800 border border-slate-600 rounded-lg p-5 w-80 shadow-2xl">
            <p className="text-white text-sm mb-4">이 파일을 삭제하시겠습니까?</p>
            <p className="text-slate-400 text-xs mb-4 truncate">{media[confirmIndex]?.name}</p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setConfirmIndex(null)}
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