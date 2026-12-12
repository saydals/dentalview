import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isBrowserVideo, type MediaFile } from '../lib/media';
import type { ViewMode } from '../lib/storage';

interface Props {
  items: MediaFile[];
  index: number;
  mode: ViewMode;
  onIndex: (i: number) => void;
  onExit: () => void;
}

type Tool = 'red' | 'yellow' | 'blue' | 'arrow' | null;
type PenColor = 'red' | 'yellow' | 'blue';

const COLORS: Record<PenColor, string> = { red: '#ef4444', yellow: '#facc15', blue: '#3b82f6' };
const MAX_ZOOM = 16;

interface Pt {
  x: number;
  y: number;
}
type Stroke =
  | { type: 'pen'; color: string; w: number; pts: Pt[] }
  | { type: 'arrow'; color: string; w: number; a: Pt; b: Pt };

interface View {
  z: number; // 처음 화면 대비 확대 배율 (>=1)
  px: number; // 이미지 좌상단의 화면 좌표
  py: number;
}

function baseScale(mode: ViewMode, nat: { w: number; h: number }, size: { w: number; h: number }) {
  switch (mode) {
    case 'original':
      return 1;
    case 'fit-height':
      return size.h / nat.h;
    case 'fit-width':
      return size.w / nat.w;
    default:
      return Math.min(size.w / nat.w, size.h / nat.h);
  }
}

const clamp = (v: number, a: number, b: number) => Math.min(Math.max(v, a), b);

function fmt(t: number) {
  if (!isFinite(t)) return '0:00';
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function drawStroke(ctx: CanvasRenderingContext2D, s: Stroke) {
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = s.w;
  if (s.type === 'pen') {
    if (s.pts.length === 1) {
      ctx.beginPath();
      ctx.arc(s.pts[0].x, s.pts[0].y, s.w / 2, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    ctx.beginPath();
    s.pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.stroke();
  } else {
    const { a, b } = s;
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    const hl = s.w * 5;
    const spread = Math.PI / 7;
    // 몸통은 머리 안쪽에서 끝내 깔끔하게
    const bx = b.x - Math.cos(ang) * hl * 0.7;
    const by = b.y - Math.sin(ang) * hl * 0.7;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(bx, by);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - hl * Math.cos(ang - spread), b.y - hl * Math.sin(ang - spread));
    ctx.lineTo(b.x - hl * Math.cos(ang + spread), b.y - hl * Math.sin(ang + spread));
    ctx.closePath();
    ctx.fill();
  }
}

export default function FullViewer({ items, index, mode, onIndex, onExit }: Props) {
  const item = items[index];
  const originalUrl = 'media://file/' + encodeURIComponent(item.path);
  // Chromium 이 못 읽는 포맷(avi/wmv/flv 등)은 ffmpeg 변환본(MP4)을 재생한다
  const [url, setUrl] = useState<string>(item.kind === 'video' && !isBrowserVideo(item.name) ? '' : originalUrl);
  useEffect(() => {
    if (item.kind !== 'video' || isBrowserVideo(item.name)) { setUrl(originalUrl); return; }
    let cancelled = false;
    setUrl('');
    window.api.ensurePlayable(item.path)
      .then((u) => { if (!cancelled) setUrl(u); })
      .catch(() => { if (!cancelled) setUrl(originalUrl); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.path]);

const areaRef = useRef<HTMLDivElement>(null);
const canvasRef = useRef<HTMLCanvasElement>(null);
const imgRef = useRef<HTMLImageElement>(null);
const videoRef = useRef<HTMLVideoElement>(null);

  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setViewState] = useState<View>({ z: 1, px: 0, py: 0 });
  const [tool, setTool] = useState<Tool>(null);
  const [lastColor, setLastColor] = useState<PenColor>('red');
  const [isFullscreen, setIsFullscreen] = useState(true);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [draft, setDraft] = useState<Stroke | null>(null);
  const [cursor, setCursor] = useState('default');

  // video state
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);

  const viewRef = useRef(view);
  const base = nat && size.w > 0 ? baseScale(mode, nat, size) : 1;
  const geo = useRef({ nat, size, base });
  geo.current = { nat, size, base };

  const clampView = useCallback((v: View): View => {
    const { nat, size, base } = geo.current;
    if (!nat) return v;
    const s = base * v.z;
    const iw = nat.w * s;
    const ih = nat.h * s;
    const px = iw <= size.w ? (size.w - iw) / 2 : clamp(v.px, size.w - iw, 0);
    const py = ih <= size.h ? (size.h - ih) / 2 : clamp(v.py, size.h - ih, 0);
    return { z: v.z, px, py };
  }, []);

  const setView = useCallback((v: View) => {
    viewRef.current = v;
    setViewState(v);
  }, []);

  // 브라우저 컨텍스트 메뉴 방지
  useEffect(() => {
    const h = (e: MouseEvent) => e.preventDefault();
    window.addEventListener('contextmenu', h);
    return () => window.removeEventListener('contextmenu', h);
  }, []);

  // 컨테이너 크기 감시
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  // 이미지가 이미 로드된 경우 naturalWidth 보정
  useLayoutEffect(() => {
    if (item.kind !== 'image') return;
    const img = imgRef.current;
    if (!img) return;
    const apply = () => {
      if (img.naturalWidth && img.naturalHeight) setNat({ w: img.naturalWidth, h: img.naturalHeight });
    };
    if (img.complete) apply();
    img.addEventListener('load', apply);
    return () => img.removeEventListener('load', apply);
  }, [item.kind, url]);

  // 크기/모드/원본크기가 바뀌면 처음 보여주는 상태로 초기화
  useEffect(() => {
    if (!nat || size.w === 0) return;
    const b = baseScale(mode, nat, size);
    setView({ z: 1, px: (size.w - nat.w * b) / 2, py: (size.h - nat.h * b) / 2 });
  }, [nat, size, mode, setView]);

  // 휠 확대/축소 (최소 = 처음 상태)
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (rightDownRef.current || (window as any).__fvRightDown) {
        const steps = ((window as any).__fvWheelSteps || 0) + (e.deltaY > 0 ? 1 : -1);
        (window as any).__fvWheelSteps = steps;
        if (Math.abs(steps) >= 2) {
          if (steps > 0 && index < items.length - 1) onIndex(index + 1);
          else if (steps < 0 && index > 0) onIndex(index - 1);
          (window as any).__fvWheelSteps = 0;
        }
        return;
      }
      if (item.kind === 'video') return;
      const { nat, size, base } = geo.current;
      if (!nat) return;
      const rect = el.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const v = viewRef.current;
      const factor = Math.exp(-e.deltaY * 0.0015);
      const nz = clamp(v.z * factor, 1, MAX_ZOOM);
      if (nz === v.z) return;
      if (nz <= 1.0001) {
        setView({ z: 1, px: (size.w - nat.w * base) / 2, py: (size.h - nat.h * base) / 2 });
        return;
      }
      const r = nz / v.z;
      setView(clampView({ z: nz, px: mx - (mx - v.px) * r, py: my - (my - v.py) * r }));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [clampView, setView]);

  const scale = base * view.z;

  // 그리기 캔버스 렌더링 (이미지 좌표계 → 확대/이동과 함께 유지)
  useEffect(() => {
    const c = canvasRef.current;
    if (!c || size.w === 0) return;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round(size.w * dpr);
    const H = Math.round(size.h * dpr);
    if (c.width !== W || c.height !== H) {
      c.width = W;
      c.height = H;
    }
    const ctx = c.getContext('2d')!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * view.px, dpr * view.py);
    strokes.forEach((s) => drawStroke(ctx, s));
    if (draft) drawStroke(ctx, draft);
  }, [strokes, draft, view, scale, size]);

  const toImg = (e: { clientX: number; clientY: number }): Pt => {
    const rect = areaRef.current!.getBoundingClientRect();
    const v = viewRef.current;
    const s = geo.current.base * v.z;
    return { x: (e.clientX - rect.left - v.px) / s, y: (e.clientY - rect.top - v.py) / s };
  };

  // 포인터 상호작용
  const rightDownRef = useRef(false);
  const lastRightClickRef = useRef(0);
  const drag = useRef<
    | null
    | { kind: 'pan'; sx: number; sy: number; px: number; py: number }
    | { kind: 'pen' }
    | { kind: 'arrow'; sx: number; sy: number }
  >(null);

  const draftRef = useRef<Stroke | null>(null);
  const updateDraft = (d: Stroke | null) => {
    draftRef.current = d;
    setDraft(d);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (!nat) return;
    const el = e.currentTarget as HTMLElement;
  if (e.button === 2) {
      rightDownRef.current = true;
      (window as any).__fvRightDown = true;
      e.preventDefault();
      e.stopPropagation();
      const now = Date.now();
      if (now - lastRightClickRef.current < 400) {
        (window as any).__fvJustExited = Date.now();
        setTimeout(() => {
          (window as any).__fvJustExited = 0;
          onExit();
        }, 120);
        return;
      }
      lastRightClickRef.current = now;
      // pan only for images
      if (item.kind === 'image') {
        const v = viewRef.current;
        drag.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, px: v.px, py: v.py };
        setCursor('grabbing');
        el.setPointerCapture(e.pointerId);
      }
      return;
    }
    if (e.button !== 0) return;
    if (item.kind === 'video' && playing) return;
    const p = toImg(e);
    const w = 4 / (geo.current.base * viewRef.current.z);
    if (tool === 'arrow') {
      drag.current = { kind: 'arrow', sx: e.clientX, sy: e.clientY };
      updateDraft({ type: 'arrow', color: COLORS[lastColor], w: w * 1.2, a: p, b: p });
    } else if (tool) {
      drag.current = { kind: 'pen' };
      updateDraft({ type: 'pen', color: COLORS[tool], w, pts: [p] });
    } else if (item.kind === 'image') {
      // left button with no tool: pan
      const v = viewRef.current;
      drag.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, px: v.px, py: v.py };
      setCursor('grabbing');
    }
    el.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (d.kind === 'pan') {
      const v = viewRef.current;
      setView(clampView({ z: v.z, px: d.px + (e.clientX - d.sx), py: d.py + (e.clientY - d.sy) }));
    } else if (d.kind === 'pen') {
      const p = toImg(e);
      const s = draftRef.current;
      if (s && s.type === 'pen') updateDraft({ ...s, pts: [...s.pts, p] });
    } else if (d.kind === 'arrow') {
      const p = toImg(e);
      const s = draftRef.current;
      if (s && s.type === 'arrow') updateDraft({ ...s, b: p });
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    rightDownRef.current = false;
    (window as any).__fvRightDown = false;
    (window as any).__fvWheelSteps = 0;
    const d = drag.current;
    drag.current = null;
    setCursor(tool ? 'crosshair' : 'default');
    if (!d) return;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (d.kind === 'pan') return;
    const s = draftRef.current;
    updateDraft(null);
    if (!s) return;
    let fin: Stroke = s;
    if (d.kind === 'arrow' && s.type === 'arrow') {
      const moved = Math.hypot(e.clientX - d.sx, e.clientY - d.sy);
      if (moved < 8) {
        // 단순 클릭: 클릭 지점을 가리키는 기본 화살표 (좌상단 → 클릭 지점)
        const len = 80 / (geo.current.base * viewRef.current.z);
        const k = len / Math.SQRT2;
        fin = { ...s, a: { x: s.b.x - k, y: s.b.y - k } };
      }
    }
    setStrokes((arr) => [...arr, fin]);
  };

  const selectTool = (t: Exclude<Tool, null>) => {
    const next = tool === t ? null : t;
    if (next && next !== 'arrow') setLastColor(next);
    setTool(next);
    setCursor(next ? 'crosshair' : 'default');
  };

  useEffect(() => {
    let cancelled = false;
    window.api?.getWindowState?.()
      .then((s) => { if (!cancelled && s) setIsFullscreen(!!s.fullscreen); })
      .catch(() => {});
    const off = window.api?.onWindowStateChanged?.((s) => setIsFullscreen(!!s.fullscreen));
    return () => { cancelled = true; off?.(); };
  }, []);

  const toggleWindowMode = useCallback(async () => {
    try {
      const s = await window.api.toggleFullscreen();
      if (s) setIsFullscreen(!!s.fullscreen);
    } catch { /* 무시 */ }
  }, []);

  const handleExit = useCallback(() => {
    (window as any).__fvJustExited = Date.now();
    (window as any).__fvWheelSteps = 0;
    setTimeout(() => { (window as any).__fvJustExited = 0; }, 500);
    onExit();
  }, [onExit]);

  const eraseAll = () => {
    setStrokes([]);
    updateDraft(null);
  };

  // 영상 제어
  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play();
    else v.pause();
  }, []);

  // 키보드
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleExit();
      else if (e.key === 'ArrowRight' && index < items.length - 1) onIndex(index + 1);
      else if (e.key === 'ArrowLeft' && index > 0) onIndex(index - 1);
      else if (e.key === ' ' && item.kind === 'video') {
        e.preventDefault();
        togglePlay();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [index, items.length, item.kind, onExit, onIndex, togglePlay]);

  const wrapperStyle: React.CSSProperties = nat
    ? {
        position: 'absolute',
        left: 0,
        top: 0,
        width: nat.w,
        height: nat.h,
        transformOrigin: '0 0',
        transform: `translate(${view.px}px, ${view.py}px) scale(${scale})`,
        pointerEvents: 'none',
        willChange: 'transform',
      }
    : {
        position: 'absolute',
        left: 0,
        top: 0,
        width: '100%',
        height: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        pointerEvents: 'none',
      };

  const penBtn = (t: PenColor, label: string) => (
    <ToolBtn key={t} active={tool === t} onClick={() => selectTool(t)} label={label}>
      <svg viewBox="0 0 24 24" className="w-6 h-6" fill="none" stroke={COLORS[t]} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" fill={COLORS[t]} fillOpacity="0.25" />
      </svg>
    </ToolBtn>
  );

  return (
    <div className="fixed inset-0 z-50 bg-black flex select-none">
      {/* 뷰어 영역 */}
      <div ref={areaRef} className="relative flex-1 overflow-hidden bg-black">
<div style={wrapperStyle}>
{!url && item.kind === 'video' && item.thumbUrl && (
  <img src={item.thumbUrl} alt={item.name} draggable={false}
    style={{ width: '100%', height: '100%', maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', display: 'block' }} />
)}
{!url && item.kind === 'video' && (
  <div className="absolute inset-0 flex items-center justify-center text-sm text-slate-300 bg-black/60 z-10 px-4 text-center">재생 가능한 형식으로 변환 중…</div>
)}
{url && item.kind === 'image' && (
  <img
    ref={imgRef}
    src={url}
    alt={item.name}
    draggable={false}
    style={{
          width: nat ? '100%' : 'auto',
          height: nat ? '100%' : 'auto',
          maxWidth: '100%',
          maxHeight: '100%',
          objectFit: 'contain',
          display: 'block',
        }}
    onLoad={(e) => setNat({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
  />
)}
{url && item.kind !== 'image' && (
  <video
    ref={videoRef}
    src={url}
    autoPlay
    playsInline
    muted={muted}
    style={{
            width: nat ? '100%' : 'auto',
            height: nat ? '100%' : 'auto',
            maxWidth: '100%',
            maxHeight: '100%',
            objectFit: 'contain',
            display: 'block',
          }}
onLoadedMetadata={(e) => {
                setNat({ w: e.currentTarget.videoWidth, h: e.currentTarget.videoHeight });
                setDuration(e.currentTarget.duration);
              }}
    onPlay={() => {
                setPlaying(true);
                setStrokes([]);
                updateDraft(null);
                setTool(null);
              }}
    onPause={() => setPlaying(false)}
    onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
  />
)}
        </div>

        <canvas
          ref={canvasRef}
          className="absolute inset-0 touch-none"
          style={{ width: size.w, height: size.h, cursor }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onContextMenu={(e) => e.preventDefault()}
        />

        {/* 파일명 / 배율 */}
        <div className="absolute top-3 left-3 flex items-center gap-2 pointer-events-none">
          <span className="text-xs text-white/80 bg-black/50 rounded px-2 py-1">
            {item.name} · {index + 1}/{items.length}
          </span>
          {view.z > 1.01 && (
            <span className="text-xs text-cyan-200 bg-black/50 rounded px-2 py-1">×{view.z.toFixed(1)}</span>
          )}
        </div>

        {/* 영상 컨트롤 */}
        {item.kind === 'video' && (
          <div className="absolute bottom-4 left-1/2 -translate-x-1/2 w-[min(640px,90%)] flex items-center gap-3 rounded-full bg-black/70 backdrop-blur px-4 py-2 text-white">
            <button onClick={togglePlay} className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-white/20" aria-label="play/pause">
              {playing ? (
                <svg viewBox="0 0 24 24" className="w-5 h-5" fill="currentColor">
                  <path d="M6 5h4v14H6zM14 5h4v14h-4z" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" className="w-5 h-5" fill="currentColor">
                  <path d="M8 5v14l11-7z" />
                </svg>
              )}
            </button>
            <span className="text-xs tabular-nums w-10 text-right">{fmt(time)}</span>
            <input
              type="range"
              min={0}
              max={duration || 0}
              step={0.05}
              value={time}
              onChange={(e) => {
                const t = Number(e.target.value);
                if (videoRef.current) videoRef.current.currentTime = t;
                setTime(t);
              }}
              className="flex-1 accent-cyan-400"
            />
            <span className="text-xs tabular-nums w-10">{fmt(duration)}</span>
            <button
              onClick={() => setMuted((m) => !m)}
              className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-white/20 text-xs"
              aria-label="mute"
            >
              {muted ? '🔇' : '🔊'}
            </button>
          </div>
        )}
      </div>

      {/* 오른쪽 툴바 */}
      <div className="w-[76px] shrink-0 bg-slate-900 border-l border-slate-700 flex flex-col items-center py-3 gap-2">
        <button
          onClick={handleExit}
          className="w-14 py-2 rounded-lg bg-slate-800 hover:bg-red-600 text-white flex flex-col items-center gap-0.5 transition-colors"
          title="Exit (Esc)"
        >
          <svg viewBox="0 0 24 24" className="w-6 h-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
          <span className="text-[11px]">Exit</span>
        </button>
        <div className="w-10 h-px bg-slate-700 my-1" />
        {penBtn('red', '빨간펜')}
        {penBtn('yellow', '노란펜')}
        {penBtn('blue', '파란펜')}
        <ToolBtn active={tool === 'arrow'} onClick={() => selectTool('arrow')} label="화살표">
          <svg viewBox="0 0 24 24" className="w-6 h-6" fill="none" stroke={COLORS[lastColor]} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 19L18 6" />
            <path d="M9 6h9v9" />
          </svg>
        </ToolBtn>
        <div className="w-10 h-px bg-slate-700 my-1" />
        <ToolBtn active={!isFullscreen} onClick={toggleWindowMode} label={isFullscreen ? '창모드' : '전체화면'}>
          {isFullscreen ? (
            <svg viewBox="0 0 24 24" className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="3" y="5" width="18" height="14" rx="1" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5" />
            </svg>
          )}
        </ToolBtn>
        <ToolBtn active={false} onClick={eraseAll} label="지우개" disabled={strokes.length === 0 && !draft}>
          <svg viewBox="0 0 24 24" className="w-6 h-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 20H9l-5-5a2 2 0 0 1 0-2.8l8.2-8.2a2 2 0 0 1 2.8 0l5 5a2 2 0 0 1 0 2.8L11 20" />
            <path d="M7 11l6 6" />
          </svg>
        </ToolBtn>

        <div className="mt-auto flex flex-col items-center gap-1.5">
          <button
            disabled={index === 0}
            onClick={() => onIndex(index - 1)}
            className="w-14 py-1.5 rounded-md bg-slate-800 text-slate-200 hover:bg-slate-700 disabled:opacity-30 text-sm"
            title="이전 (←)"
          >
            ◀
          </button>
          <button
            disabled={index >= items.length - 1}
            onClick={() => onIndex(index + 1)}
            className="w-14 py-1.5 rounded-md bg-slate-800 text-slate-200 hover:bg-slate-700 disabled:opacity-30 text-sm"
            title="다음 (→)"
          >
            ▶
          </button>
        </div>
      </div>
    </div>
  );
}

function ToolBtn({
  active,
  onClick,
  label,
  children,
  disabled,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={label}
      className={`w-14 py-2 rounded-lg flex flex-col items-center gap-0.5 transition-colors disabled:opacity-40 ${
        active ? 'bg-cyan-600 text-white ring-2 ring-cyan-300' : 'bg-slate-800 text-slate-200 hover:bg-slate-700'
      }`}
    >
      {children}
      <span className="text-[11px] leading-none">{label}</span>
    </button>
  );
}
