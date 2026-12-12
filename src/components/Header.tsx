import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ViewMode } from '../lib/storage';

interface Props {
  thumbSize: number;
  onThumbSize: (n: number) => void;
  viewMode: ViewMode;
  onViewMode: (m: ViewMode) => void;
  onOpen: () => void;
  onExit: () => void;
  onResetThumbs?: () => void;
  rootName?: string;
}

const PRESETS = [
  { label: 'Small', v: 110 },
  { label: 'Medium', v: 170 },
  { label: 'Large', v: 240 },
  { label: 'X-Large', v: 340 },
];

const VIEW_OPTIONS: { v: ViewMode; title: string; desc: string }[] = [
  { v: 'original', title: '원본 크기', desc: '이미지를 100% 원본 크기로 표시' },
  { v: 'fit-height', title: '세로 맞춤', desc: '화면 세로 높이에 맞춤' },
  { v: 'fit-width', title: '가로 맞춤', desc: '화면 가로 폭에 맞춤' },
  { v: 'auto', title: '자동 확대', desc: '화면에 가득 차도록 자동 확대/축소' },
];

function Menu({
  label,
  icon,
  open,
  setOpen,
  children,
}: {
  label: string;
  icon: ReactNode;
  open: boolean;
  setOpen: (b: boolean) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [open, setOpen]);
  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen(!open)}
        className={`flex items-center gap-2 px-4 h-10 rounded-md text-sm font-medium transition-colors ${
          open ? 'bg-cyan-600 text-white' : 'text-slate-200 hover:bg-slate-700'
        }`}
      >
        {icon}
        {label}
        <svg width="10" height="10" viewBox="0 0 10 10" className="opacity-70">
          <path d="M1 3l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </button>
      {open && (
        <div className="absolute left-0 top-12 z-40 min-w-72 rounded-lg border border-slate-600 bg-slate-800 p-3 shadow-2xl">
          {children}
        </div>
      )}
    </div>
  );
}

const iconCls = 'w-4 h-4';

export default function Header({ thumbSize, onThumbSize, viewMode, onViewMode, onOpen, onExit, onResetThumbs, rootName }: Props) {
  const [menu, setMenu] = useState<'thumb' | 'view' | null>(null);
  const [draft, setDraft] = useState(thumbSize);
  const [isFullscreen, setIsFullscreen] = useState(true);
  useEffect(() => setDraft(thumbSize), [thumbSize]);

  useEffect(() => {
    let cancelled = false;
    window.api?.getWindowState?.()
      .then((s) => { if (!cancelled && s) setIsFullscreen(!!s.fullscreen); })
      .catch(() => {});
    const off = window.api?.onWindowStateChanged?.((s) => setIsFullscreen(!!s.fullscreen));
    return () => { cancelled = true; off?.(); };
  }, []);

  const toggleWindowMode = async () => {
    try {
      const s = await window.api.toggleFullscreen();
      if (s) setIsFullscreen(!!s.fullscreen);
    } catch { /* 무시 */ }
  };

  const commit = (n: number) => {
    setMenu(null);
    if (n !== thumbSize) onThumbSize(n);
  };

  return (
    <header className="h-14 shrink-0 flex items-center gap-2 px-4 bg-slate-900 border-b border-slate-700 select-none">
      <div className="flex items-center gap-2 mr-6">
        <svg viewBox="0 0 24 24" className="w-7 h-7 text-cyan-400" fill="currentColor">
          <path d="M12 2C9.5 2 8 3 6.5 3 4.5 3 3 4.8 3 7.5c0 2 .8 3.5 1.4 5.2.7 2 .8 3.8 1.3 6 .3 1.5 1.1 3.3 2.3 3.3 1.5 0 1.6-3 2.3-5 .3-.9.9-1.5 1.7-1.5s1.4.6 1.7 1.5c.7 2 .8 5 2.3 5 1.2 0 2-1.8 2.3-3.3.5-2.2.6-4 1.300-6C20.200 11 21 9.500 21 7.500 21 4.800 19.500 3 17.500 3 16 3 14.500 2 12 2z" />
        </svg>
        <h1 className="text-lg font-bold tracking-wide text-white">Dental Viewer</h1>
      </div>

      <button
        onClick={() => {
          setMenu(null);
          onOpen();
        }}
        className="flex items-center gap-2 px-4 h-10 rounded-md text-sm font-medium text-slate-200 hover:bg-slate-700"
      >
        <svg className={iconCls} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
        </svg>
        Open
      </button>

      <Menu
        label="Thumbnail"
        open={menu === 'thumb'}
        setOpen={(b) => setMenu(b ? 'thumb' : null)}
        icon={
          <svg className={iconCls} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="3" y="3" width="7" height="7" />
            <rect x="14" y="3" width="7" height="7" />
            <rect x="3" y="14" width="7" height="7" />
            <rect x="14" y="14" width="7" height="7" />
          </svg>
        }
      >
        <div className="text-xs text-slate-400 mb-2">썸네일 크기 설정</div>
        <div className="grid grid-cols-4 gap-1.5 mb-3">
          {PRESETS.map((p) => (
            <button
              key={p.v}
              onClick={() => commit(p.v)}
              className={`py-1.5 rounded text-xs font-medium ${
                thumbSize === p.v ? 'bg-cyan-600 text-white' : 'bg-slate-700 text-slate-200 hover:bg-slate-600'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-3">
          <input
            type="range"
            min={80}
            max={400}
            step={10}
            value={draft}
            onChange={(e) => setDraft(Number(e.target.value))}
            onPointerUp={() => commit(draft)}
            onKeyUp={() => commit(draft)}
            className="flex-1 accent-cyan-500"
          />
          <span className="w-16 text-right text-sm text-slate-200 tabular-nums">{draft}px</span>
        </div>
        <p className="mt-2 text-[11px] leading-snug text-slate-500">
          크기를 변경하면 썸네일이 해당 크기로 다시 생성되어 폴더의 .dv_thumbs 에 저장됩니다.
        </p>
        {onResetThumbs && (
          <button
            onClick={() => {
              onResetThumbs();
              setMenu(null);
            }}
            className="mt-2 w-full py-1.5 rounded text-xs font-medium bg-red-600/80 text-white hover:bg-red-600"
          >
            썸네일 초기화 (모두 삭제 후 재생성)
          </button>
        )}
      </Menu>

      <Menu
        label="View"
        open={menu === 'view'}
        setOpen={(b) => setMenu(b ? 'view' : null)}
        icon={
          <svg className={iconCls} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        }
      >
        <div className="text-xs text-slate-400 mb-2">전체화면 이미지 표시 방식</div>
        <div className="flex flex-col gap-1">
          {VIEW_OPTIONS.map((o) => (
            <button
              key={o.v}
              onClick={() => {
                onViewMode(o.v);
                setMenu(null);
              }}
              className={`flex items-start gap-3 text-left rounded px-3 py-2 ${
                viewMode === o.v ? 'bg-cyan-600/20 ring-1 ring-cyan-500' : 'hover:bg-slate-700'
              }`}
            >
              <span
                className={`mt-1 w-3 h-3 rounded-full border-2 ${
                  viewMode === o.v ? 'border-cyan-400 bg-cyan-400' : 'border-slate-500'
                }`}
              />
              <span>
                <span className="block text-sm text-white">{o.title}</span>
                <span className="block text-xs text-slate-400">{o.desc}</span>
              </span>
            </button>
          ))}
        </div>
      </Menu>

      <button
        onClick={onExit}
        className="flex items-center gap-2 px-4 h-10 rounded-md text-sm font-medium text-slate-200 hover:bg-red-600"
      >
        <svg className={iconCls} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
        </svg>
        Exit
      </button>

      <div className="ml-auto flex items-center gap-2">
        <span className="text-xs text-slate-400 truncate max-w-80">{rootName ? `📁 ${rootName}` : ''}</span>
        <button
          onClick={toggleWindowMode}
          className="w-10 h-10 shrink-0 rounded-md border border-slate-600 text-slate-200 hover:bg-slate-700 hover:text-white flex items-center justify-center"
          title={isFullscreen ? '창모드로 전환' : '전체화면으로 전환'}
          aria-label={isFullscreen ? '창모드로 전환' : '전체화면으로 전환'}
        >
          {isFullscreen ? (
            // 전체화면 중: 창모드 아이콘 (네모)
            <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="3" y="5" width="18" height="14" rx="1" />
            </svg>
          ) : (
            // 창모드 중: 전체화면 아이콘 (네모 + 모서리)
            <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5" />
            </svg>
          )}
        </button>
      </div>
    </header>
  );
}
