import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isBrowserVideo, type MediaFile } from '../lib/media';
import type { ViewMode } from '../lib/storage';

interface Props {
  items: MediaFile[];
  index: number;
  mode: ViewMode;
  onIndex: (i: number) => void;
  onExit: () => void;
  /** 변환으로 원본이 .mp4 로 교체됐음을 부모에게 알림 (목록 갱신 + 썸네일 재생성용) */
  /** 기본팬으로 지정된 도구 (미설정 시 빨간펜) */
  defaultPen?: PenTool;
  /** 기본 화살표 색상 */
  defaultArrowColor?: PenColor;
  /** 기본펜 지정 변경 콜백 (전역 설정 저장용) */
  onSetDefaultPen?: (pen: PenTool) => void;
  /** 기본 화살표 색상 변경 콜백 */
  onSetDefaultArrowColor?: (color: PenColor) => void;
  /** 뷰어 툴바 캡쳐: 툴바를 제외한 뷰어 영역 rect를 넘겨 메인에서 창을 캡쳐 */
  onViewerCapture?: (rect: { x: number; y: number; width: number; height: number }) => void;
}

type Tool = 'red' | 'yellow' | 'blue' | 'arrow' | null;
type PenColor = 'red' | 'yellow' | 'blue';
type PenTool = 'red' | 'yellow' | 'blue' | 'arrow';

const COLORS: Record<PenColor, string> = { red: '#ef4444', yellow: '#facc15', blue: '#3b82f6' };
const MAX_ZOOM = 16;

// 확대(줌) 상태 스냅샷: 창 포커스를 잃었다 돌아올 때 (Alt+Tab 등) 크기/원본크기
// 재통보로 뷰가 z=1로 초기화되는 경우를 대비해 마지막 확대 상태를 보관한다.
// 모듈 레벨에 두어 컴포넌트가 재마운트돼도 (같은 페이지 세션 내에서는) 유지된다.
interface ZoomSnapshot {
  path: string;
  view: View;
  size: { w: number; h: number };
  nat: { w: number; h: number };
  mode: ViewMode;
}
let zoomSnapshot: ZoomSnapshot | null = null;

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

export default function FullViewer({ items, index, mode, onIndex, onExit, defaultPen = 'red', defaultArrowColor = 'red', onSetDefaultPen, onSetDefaultArrowColor, onViewerCapture }: Props) {
  const item = items[index];
  const isGbz = item.kind === 'gbz';
  const [gbzEntries, setGbzEntries] = useState<{ name: string; kind: 'image' | 'video' | 'gbz'; size: number; mod: number }[]>([]);
  const [gbzIndex, setGbzIndex] = useState(0);
  // GBZ 토글: false=현재 사진, true=다음 사진 표시
  const [gbzShowNext, setGbzShowNext] = useState(false);
  const [error, setError] = useState('');
  const [gbzUrl, setGbzUrl] = useState('');
  const gbzEntry = gbzEntries[gbzIndex + Number(gbzShowNext)];
  useEffect(() => {
    if (!isGbz) return;
    let cancelled = false;
    window.api.gbzList(item.path).then(entries => {
      if (cancelled) return;
      if (!entries.length) setError('GBZ에 표시할 파일이 없습니다.');
      setGbzEntries(entries);
    }).catch(() => { if (!cancelled) setError('GBZ를 읽을 수 없습니다.'); });
    return () => { cancelled = true; };
  }, [isGbz, item.path]);

  useEffect(() => {
    if (!gbzEntry) return;
    let cancelled = false;
    setError('');
    window.api.gbzExtractEntry(item.path, gbzEntry.name).then(p => {
      if (!cancelled) setGbzUrl('media://file/' + encodeURIComponent(p));
    }).catch(() => { if (!cancelled) setError('GBZ 항목을 읽을 수 없습니다.'); });
    return () => { cancelled = true; };
  }, [item.path, gbzEntry]);

  const gotoGbz = (next: number, preview = false) => {
    if (!isGbz || !gbzEntries[next + Number(preview)]) return;
    setGbzShowNext(preview);
    setGbzIndex(next);
    if (gbzEntries[next + Number(preview)] === gbzEntry) return;
    setError('');
    setGbzUrl('');
    setStrokes([]);
    setDraft(null);
    if (!preview && !gbzShowNext) { fitKeyRef.current = null; setView({ z: 1, px: 0, py: 0 }); }
    setNat(null);
  };
  const toggleGbzNext = () => gotoGbz(gbzIndex, !gbzShowNext);

  const tooLong = item.kind === 'video' && !!item.unsupportedLong;
  const [convert, setConvert] = useState(item.kind === 'video' && !isBrowserVideo(item.name));
  const [convertedUrl, setConvertedUrl] = useState('');
  const [convertPct, setConvertPct] = useState<number | null>(null);
  const request = useRef('');
  const url = tooLong ? '' : isGbz ? gbzUrl : convert ? convertedUrl : 'media://file/' + encodeURIComponent(item.path);
  useEffect(() => {
    if (!convert || tooLong) return;
    const id = crypto.randomUUID();
    request.current = id;
    setConvertPct(0);
    const unsub = window.api.onConvertProgress(data => {
      if (data.id === id && request.current === id) setConvertPct(data.pct);
    });
    window.api.ensurePlayable(item.path, id)
      .then(u => { if (request.current === id) setConvertedUrl(u); })
      .catch(e => { if (request.current === id) setError('동영상 변환 실패 · ' + String(e)); })
      .finally(() => {
        if (request.current === id) { request.current = ''; setConvertPct(null); }
      });
    return () => {
      unsub();
      if (request.current === id) {
        request.current = '';
        void window.api.cancelConvert(id).catch(console.error);
      }
    };
  }, [item.path, convert, tooLong]);

  const cancelPlayback = () => {
    const id = request.current;
    if (!id) return;
    request.current = '';
    void window.api.cancelConvert(id).catch(console.error);
    setError('변환을 취소했습니다. 원본은 유지됩니다.');
  };

const areaRef = useRef<HTMLDivElement>(null);
const canvasRef = useRef<HTMLCanvasElement>(null);
const imgRef = useRef<HTMLImageElement>(null);
const videoRef = useRef<HTMLVideoElement>(null);

  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setViewState] = useState<View>({ z: 1, px: 0, py: 0 });
  // 열릴 때 기본팬으로 그리기 우선. 사용자가 다른 펜으로 바꾸면 이 이미지가 닫힐 때까지 유지된다.
  const [tool, setTool] = useState<Tool>(defaultPen);
  const [captureBusy, setCaptureBusy] = useState(false);
  const [lastColor, setLastColor] = useState<PenColor>(defaultPen === 'arrow' ? defaultArrowColor : (defaultPen as PenColor));
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [draft, setDraft] = useState<Stroke | null>(null);
  const [cursor, setCursor] = useState('crosshair');
  // 툴 버튼 우측버튼 1초 유지로 기본펜을 지정하기 위한 타이머
  const defaultPenTimer = useRef<number | null>(null);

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
    const updateSize = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      // 창을 다른 앱으로 전환(Alt+Tab)했다 돌아오면 레이아웃이 순간 0이 되거나
      // 같은 크기가 재통보될 수 있다. 이때 새 객체로 setSize하면 [nat,size,mode]
      // 의존 리셋 이펙트가 재실행돼 확대가 풀리므로, 동일 크기는 무시하고
      // 0 크기는 기존 크기를 유지한다.
      if (w === 0 || h === 0) return;
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    updateSize();
    return () => ro.disconnect();
  }, []);

  // 원본 크기 반영: 크기가 같으면 기존 객체를 유지한다 (새 객체로 setNat하면
  // [nat,size,mode] 의존 리셋 이펙트가 재실행돼 확대가 풀릴 수 있다)
  const applyNat = useCallback((nw: number, nh: number) => {
    if (!nw || !nh) return;
    setNat((prev) => (prev && prev.w === nw && prev.h === nh ? prev : { w: nw, h: nh }));
  }, []);

  // 이미지가 이미 로드된 경우 naturalWidth 보정
  useLayoutEffect(() => {
    if (item.kind !== 'image') return;
    const img = imgRef.current;
    if (!img) return;
    const apply = () => applyNat(img.naturalWidth, img.naturalHeight);
    if (img.complete) apply();
    img.addEventListener('load', apply);
    return () => img.removeEventListener('load', apply);
  }, [item.kind, url, applyNat]);

  const pathRef = useRef(item.path);
  pathRef.current = item.path;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // 직전 컨테이너 크기 (크기 변경 시 확대 유지용)
  const prevSizeRef = useRef(size);
  // fit(처음 보여주는 상태) 적용 키: 사진/모드/원본크기 조합당 1회만 초기화한다
  const fitKeyRef = useRef<string | null>(null);

  // 사진/모드가 바뀔 때만 처음 보여주는 상태로 초기화한다.
  // 창 크기만 바뀐 경우는 아래 이펙트에서 확대를 유지하므로 여기서는 건드리지 않는다.
  // (기존에는 [nat, size, mode] 모두에 반응해, Alt+Tab 복귀 시 크기/원본크기가
  //  재통보되는 것만으로 확대가 z=1로 풀렸다)
  useEffect(() => {
    if (!nat || size.w === 0) return;
    const key = `${item.path}|${mode}|${nat.w}x${nat.h}`;
    if (fitKeyRef.current === key) return;
    fitKeyRef.current = key;
    const b = baseScale(mode, nat, size);
    setView({ z: 1, px: (size.w - nat.w * b) / 2, py: (size.h - nat.h * b) / 2 });
  }, [nat, size, mode, item.path, setView]);

  // 창 크기만 바뀐 경우: 확대 배율과 화면 중심을 유지한 채 재배치한다
  useEffect(() => {
    const prev = prevSizeRef.current;
    prevSizeRef.current = size;
    if (!nat || size.w === 0 || prev.w === 0) return;
    if (prev.w === size.w && prev.h === size.h) return;
    const bNew = baseScale(mode, nat, size);
    const v = viewRef.current;
    if (v.z <= 1.0001) {
      setView({ z: 1, px: (size.w - nat.w * bNew) / 2, py: (size.h - nat.h * bNew) / 2 });
      return;
    }
    const bOld = baseScale(mode, nat, prev);
    const cx = (prev.w / 2 - v.px) / (bOld * v.z);
    const cy = (prev.h / 2 - v.py) / (bOld * v.z);
    setView(clampView({ z: v.z, px: size.w / 2 - cx * bNew * v.z, py: size.h / 2 - cy * bNew * v.z }));
  }, [size, nat, mode, clampView, setView]);

  // 확대 상태를 스냅샷으로 보관 (포커스 복귀 시 복원 대비).
  // 사용자가 의도적으로 1배로 되돌린 경우 스냅샷도 지워 복원되지 않게 한다.
  useEffect(() => {
    if (view.z > 1.0001) {
      if (nat && size.w > 0) {
        zoomSnapshot = { path: item.path, view: { ...view }, size: { ...size }, nat: { ...nat }, mode };
      }
    } else if (zoomSnapshot && zoomSnapshot.path === item.path) {
      zoomSnapshot = null;
    }
  }, [view, nat, size, mode, item.path]);
  useEffect(() => () => { zoomSnapshot = null; }, []);

  // 창 포커스를 잃었다 돌아왔을 때 (Alt+Tab 등) 확대가 풀려 있으면 스냅샷으로 복원
  useEffect(() => {
    const restore = () => {
      const snap = zoomSnapshot;
      if (!snap || snap.path !== pathRef.current) return;
      if (viewRef.current.z > 1.0001) return;
      const { nat: nNow, size: sNow } = geo.current;
      if (!nNow || sNow.w === 0) return;
      let { px, py } = snap.view;
      if (snap.size.w !== sNow.w || snap.size.h !== sNow.h) {
        const bSnap = baseScale(snap.mode, snap.nat, snap.size);
        const bNow = baseScale(modeRef.current, nNow, sNow);
        const cx = (snap.size.w / 2 - snap.view.px) / (bSnap * snap.view.z);
        const cy = (snap.size.h / 2 - snap.view.py) / (bSnap * snap.view.z);
        px = sNow.w / 2 - cx * bNow * snap.view.z;
        py = sNow.h / 2 - cy * bNow * snap.view.z;
      }
      setView(clampView({ z: snap.view.z, px, py }));
      fitKeyRef.current = `${snap.path}|${modeRef.current}|${nNow.w}x${nNow.h}`;
    };
    const onVis = () => { if (!document.hidden) restore(); };
    window.addEventListener('focus', restore);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('focus', restore);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [clampView, setView]);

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
      const coeff = e.deltaY < 0 ? 0.0015 * 0.5 * 1.2 : 0.0015;
      const factor = Math.exp(-e.deltaY * coeff);
      const nz = clamp(v.z * factor, 1, MAX_ZOOM);
      if (nz === v.z) return;
      if (nz <= 1.0001) {
        setView({ z: 1, px: (size.w - nat.w * base) / 2, py: (size.h - nat.h * base) / 2 });
        return;
      }
      const r = nz / v.z;
      const zoomingIn = nz > v.z;
      if (zoomingIn) {
        const tm = trackedMouseRef.current ?? mousePosRef.current ?? { x: mx, y: my };
        const cx = size.w / 2;
        const cy = size.h / 2;
        const nearCenter = Math.abs(tm.x - cx) <= size.w * 0.15 && Math.abs(tm.y - cy) <= size.h * 0.15;
        if (nearCenter) {
          setView(clampView({ z: nz, px: mx - (mx - v.px) * r, py: my - (my - v.py) * r }));
        } else {
          const sOld = base * v.z;
          const sNew = base * nz;
          const ix = (tm.x - v.px) / sOld;
          const iy = (tm.y - v.py) / sOld;
          const pxNew = size.w / 2 - ix * sNew;
          const pyNew = size.h / 2 - iy * sNew;
          setView(clampView({ z: nz, px: pxNew, py: pyNew }));
        }
      } else {
        setView(clampView({ z: nz, px: mx - (mx - v.px) * r, py: my - (my - v.py) * r }));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [clampView, setView, index, items.length, item.kind, onIndex]);

  // 마우스 위치 추적 (1초 간격)
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const onMove = (e: MouseEvent) => {
      const rect = el.getBoundingClientRect();
      mousePosRef.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };
    el.addEventListener('mousemove', onMove);
    return () => el.removeEventListener('mousemove', onMove);
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => {
      if (mousePosRef.current) trackedMouseRef.current = { ...mousePosRef.current };
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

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
  const mousePosRef = useRef<{ x: number; y: number } | null>(null);
  const trackedMouseRef = useRef<{ x: number; y: number } | null>(null);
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
      if (item.kind === 'video') {
        // 동영상 우클릭: 재생/일시정지 토글 (그리기와 이동은 하지 않는다)
        togglePlay();
      } else {
        // 이미지는 우클릭 드래그로 이동만 유지한다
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
    } else {
      // 펜이 선택되지 않은 경우 좌클릭은 아무 동작도 하지 않는다 (좌클릭 이동 제거)
      return;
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

  // 뷰어 캡쳐: 툴바를 제외한 뷰어 영역(areaRef)만 메인에 넘겨 그 안에서 드래그 선택
  const handleViewerCapture = () => {
    if (!onViewerCapture || captureBusy) return;
    const el = areaRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    setCaptureBusy(true);
    onViewerCapture({ x: r.x, y: r.y, width: r.width, height: r.height });
    window.setTimeout(() => setCaptureBusy(false), 1500);
  };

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

  // 툴 버튼 우측버튼 1초 유지 → 기본펜으로 지정 (주황색 마킹)
  const clearDefaultPenTimer = () => {
    if (defaultPenTimer.current) { window.clearTimeout(defaultPenTimer.current); defaultPenTimer.current = null; }
  };
  useEffect(() => clearDefaultPenTimer, []);
  const defaultPenHandlers = (t: PenTool) => ({
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
    onPointerDown: (e: React.PointerEvent) => {
      if (e.button !== 2) return;
      e.preventDefault();
      clearDefaultPenTimer();
      defaultPenTimer.current = window.setTimeout(() => {
        defaultPenTimer.current = null;
        onSetDefaultPen?.(t);
        if (t === 'arrow') onSetDefaultArrowColor?.(lastColor);
        setTool(t);
        if (t !== 'arrow') setLastColor(t as PenColor);
        setCursor('crosshair');
      }, 1000);
    },
    onPointerUp: clearDefaultPenTimer,
    onPointerLeave: clearDefaultPenTimer,
    onPointerCancel: clearDefaultPenTimer,
  });

  const penBtn = (t: PenColor, label: string) => (
    <ToolBtn key={t} active={tool === t} onClick={() => selectTool(t)} label={label} isDefault={defaultPen === t} {...defaultPenHandlers(t)}>
      <svg viewBox="0 0 24 24" className="w-9 h-9" fill="none" stroke={COLORS[t]} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" fill={COLORS[t]} fillOpacity="0.25" />
      </svg>
    </ToolBtn>
  );

  // 이미지/영상이 바뀔 때 그리기/뷰 상태 초기화 (팬 선택은 유지)
  useEffect(() => {
    setStrokes([]);
    setDraft(null);
    draftRef.current = null;
    setNat(null);
    setView({ z: 1, px: 0, py: 0 });
    setPlaying(false);
    setTime(0);
    setDuration(0);
  }, [item?.path]);

  return (
  <div className="fixed inset-0 z-50 bg-black flex select-none">
      {/* 뷰어 영역 */}
      <div ref={areaRef} className="relative flex-1 overflow-hidden bg-black">
      {/* 방어: 5분 초과 동영상 안내 */}
      {item.kind === 'video' && !!item.unsupportedLong && (
        <div className="absolute inset-0 flex items-center justify-center text-sm text-slate-300 bg-black/70 z-10 px-4 text-center">
          <div>5분이 넘는 동영상은 지원하지 않습니다.</div>
        </div>
      )}

{error && (
  <div role="alert" className="absolute inset-0 z-10 flex flex-col gap-4 items-center justify-center bg-black/90 text-white px-6 break-all">
    <span>{error}</span>
    {item.kind === 'video' && !convert && !tooLong && (
      <button className="bg-cyan-700 px-4 py-2 rounded" onClick={() => { setError(''); setConvert(true); }}>
        원본을 유지하고 재생용으로 변환
      </button>
    )}
    <button className="bg-slate-700 px-4 py-2 rounded" onClick={handleExit}>닫기</button>
  </div>
)}
{!url && !error && !tooLong && item.kind === 'video' && (
  <div className="absolute inset-0 flex items-center justify-center text-sm text-slate-300 bg-black/60 z-10 px-4 text-center">
    <div>
      <div>재생 가능한 형식으로 변환 중… {convertPct !== null ? `${convertPct}%` : ''}</div>
      <button
        onClick={cancelPlayback}
        className="mt-3 px-3 py-1.5 rounded bg-slate-700 text-white text-xs hover:bg-slate-600"
      >
        취소
      </button>
    </div>
  </div>
)}
<div style={wrapperStyle}>
{!url && item.kind === 'video' && item.thumbUrl && (
  <img src={item.thumbUrl} alt={item.name} draggable={false}
    style={{ width: '100%', height: '100%', maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', display: 'block' }} />
)}
{url && (isGbz ? gbzEntry?.kind === 'image' : item.kind === 'image') && (
  <img
    ref={imgRef}
    onError={() => setError('이미지를 읽을 수 없습니다.')}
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
    onLoad={(e) => applyNat(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)}
  />
)}
{url && !(isGbz ? gbzEntry?.kind === 'image' : item.kind === 'image') && (
  <video
    ref={videoRef}
    onError={() => setError('동영상을 재생할 수 없습니다. 파일 또는 코덱을 확인하세요.')}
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
                // 방어: 메타데이터 길이가 5분을 넘으면 재생을 즉시 중단한다
                if (e.currentTarget.duration > 300) {
                  setError('5분이 넘는 동영상은 지원하지 않습니다.');
                  e.currentTarget.pause();
                  e.currentTarget.removeAttribute('src');
                  e.currentTarget.load();
                  return;
                }
                applyNat(e.currentTarget.videoWidth, e.currentTarget.videoHeight);
                setDuration(e.currentTarget.duration);
              }}
    onPlay={() => {
                setPlaying(true);
                setStrokes([]);
                updateDraft(null);
                // 재생 중에는 그릴 수 없으므로 도구 선택을 해제한다 (재생을 멈추면 기본팬으로 복귀)
                setTool(null);
                setCursor('default');
              }}
            onPause={() => {
                setPlaying(false);
                // 일시정지하면 기본팬으로 그리는 상태로 복귀한다
                if (!tool) {
                  setTool(defaultPen);
                  if (defaultPen !== 'arrow') setLastColor(defaultPen);
                  setCursor('crosshair');
                }
              }}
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
          onDoubleClick={(e) => {
            // 왼쪽 더블클릭으로 전체화면 닫기. 첫 클릭으로 그려진 점은 버리고 종료한다.
            e.preventDefault();
            e.stopPropagation();
            drag.current = null;
            updateDraft(null);
            handleExit();
          }}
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

      {isGbz && gbzEntries.length > 0 && (
        <div className="absolute right-[126px] top-1/2 -translate-y-1/2 z-20 flex flex-col gap-2">
          <button
            disabled={gbzIndex <= 0}
            onClick={() => gotoGbz(gbzIndex - 1)}
            className="w-[84px] h-[81px] rounded-[10px] bg-orange-500 text-white flex items-center justify-center shadow-lg hover:bg-orange-400 disabled:bg-orange-700 disabled:text-orange-200 disabled:cursor-default"
            title="GBZ 이전"
          >
            <svg viewBox="0 0 24 24" className="w-9 h-9" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M15 18l-6-6 6-6" />
            </svg>
          </button>
          <button
            disabled={gbzIndex >= gbzEntries.length - 1}
            onClick={() => gotoGbz(gbzIndex + 1)}
            className="w-[84px] h-[81px] rounded-[10px] bg-orange-500 text-white flex items-center justify-center shadow-lg hover:bg-orange-400 disabled:bg-orange-700 disabled:text-orange-200 disabled:cursor-default"
            title="GBZ 다음"
          >

            <svg viewBox="0 0 24 24" className="w-9 h-9" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 18l6-6-6-6" />
            </svg>
          </button>
          {/* 버튼 하나 높이만큼 띄우고 배치하는 GBZ 현재↔다음 토글 (이전/다음 버튼과 동일 크기) */}
          <button
            disabled={gbzIndex >= gbzEntries.length - 1}
            onClick={() => void toggleGbzNext()}
            className="mt-[81px] w-[84px] h-[81px] rounded-[10px] bg-orange-500 text-white flex items-center justify-center shadow-lg hover:bg-orange-400 disabled:bg-orange-700 disabled:text-orange-200 disabled:cursor-default"
            title={gbzShowNext ? '현재 사진' : '다음 사진'}
          >
            <span className="text-[36px] leading-none font-bold">&lt;&gt;</span>
          </button>
        </div>
      )}

      {/* 오른쪽 툴바 */}
      <div className="w-[114px] shrink-0 bg-slate-900 border-l border-slate-700 flex flex-col items-center py-[18px] gap-3 text-[16px]">
        <button
          onClick={handleExit}
          className="w-[84px] py-3 rounded-[10px] bg-slate-800 hover:bg-red-600 text-white flex flex-col items-center gap-1 transition-colors"
          title="Exit (Esc)"
        >
          <svg viewBox="0 0 24 24" className="w-9 h-9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
          <span className="text-[17px] leading-none">Exit</span>
        </button>
        <div className="w-10 h-px bg-slate-700 my-1" />
        {penBtn('red', '빨간펜')}
        {penBtn('yellow', '노란펜')}
        {penBtn('blue', '파란펜')}
        <ToolBtn active={tool === 'arrow'} onClick={() => selectTool('arrow')} label="화살표" isDefault={defaultPen === 'arrow'} {...defaultPenHandlers('arrow')}>
          <svg viewBox="0 0 24 24" className="w-9 h-9" fill="none" stroke={COLORS[lastColor]} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 19L18 6" />
            <path d="M9 6h9v9" />
          </svg>
        </ToolBtn>
        <div className="w-10 h-px bg-slate-700 my-1" />
        <ToolBtn active={false} onClick={eraseAll} label="지우개" disabled={strokes.length === 0 && !draft}>
          <svg viewBox="0 0 24 24" className="w-9 h-9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 20H9l-5-5a2 2 0 0 1 0-2.8l8.2-8.2a2 2 0 0 1 2.8 0l5 5a2 2 0 0 1 0 2.8L11 20" />
            <path d="M7 11l6 6" />
          </svg>
        </ToolBtn>
        <div className="w-10 h-px bg-slate-700 my-1" />

        <ToolBtn active={false} onClick={() => onIndex(index - 1)} label="이전" disabled={index === 0}>
          <svg viewBox="0 0 24 24" className="w-9 h-9" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </ToolBtn>
        <ToolBtn active={false} onClick={() => onIndex(index + 1)} label="다음" disabled={index >= items.length - 1}>
          <svg viewBox="0 0 24 24" className="w-9 h-9" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M9 18l6-6-6-6" />
          </svg>
        </ToolBtn>
        {/* 캡쳐: 툴바 맨 아래에 고정 */}
        <div className="mt-auto flex flex-col items-center">
          <ToolBtn active={false} onClick={handleViewerCapture} label="캡쳐" disabled={captureBusy || !onViewerCapture}>
            <svg viewBox="0 0 24 24" className="w-9 h-9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
              <circle cx="12" cy="13" r="4" />
            </svg>
          </ToolBtn>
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
  isDefault,
  ...rest
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  children: React.ReactNode;
  disabled?: boolean;
  /** 기본펜 지정 버튼: 우측 하단에 주황색 마킹 표시 */
  isDefault?: boolean;
  onContextMenu?: (e: React.MouseEvent) => void;
  onPointerDown?: (e: React.PointerEvent) => void;
  onPointerUp?: (e: React.PointerEvent) => void;
  onPointerLeave?: (e: React.PointerEvent) => void;
  onPointerCancel?: (e: React.PointerEvent) => void;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={label}
      {...rest}
      className={`relative w-[84px] h-[81px] rounded-[10px] flex items-center justify-center transition-colors disabled:opacity-40 ${
        active ? 'bg-cyan-600 text-white ring-2 ring-cyan-300' : 'bg-slate-800 text-slate-200 hover:bg-slate-700'
      }`}
    >
      {children}
      {isDefault && <span className="absolute bottom-1 right-1 w-3 h-3 rounded-full bg-orange-500" />}
    </button>
  );
}
