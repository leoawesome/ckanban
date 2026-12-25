// A picture that can be made bigger with a slider (100% = the whole picture), moved by scrolling or dragging. Used by
// the enlarged browser picture (features/ticket/LiveView.tsx) and the photo viewer (PhotoViewer.tsx). The stage and
// the slider are two parts, so the viewer can put its own buttons between them.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { MAX_ZOOM, isTap, pinchZoom, realZoom, wheelZoom } from "../lib/photoSteps";

type Zoomer = ReturnType<typeof useZoom>;
type Point = { x: number; y: number };
/** `part` of the picture (0 to 1 each way) belongs at `to` in the stage (px from its top left; null: its middle). */
type View = { zoom: number; part: Point; to: Point | null };

export function useZoom() {
  const stage = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ zoom: 100, part: { x: 0.5, y: 0.5 }, to: null });
  // The zoom asked for last: a pinch sends its next step before React has drawn this one.
  const latest = useRef(100);

  /** The part of the picture at a point on the screen. */
  function partAt({ x, y }: Point): Point {
    const p = stage.current?.querySelector("img")?.getBoundingClientRect();
    return p ? { x: (x - p.left) / p.width || 0, y: (y - p.top) / p.height || 0 } : { x: 0.5, y: 0.5 };
  }

  /** Zooms round what is in the middle now, or round `at` (a point on the screen), which goes to the middle. */
  function changeZoom(next: number, at?: Point) {
    const el = stage.current;
    if (next === latest.current && !at) return;
    latest.current = next;
    const s = el?.getBoundingClientRect();
    const middle = el && s ? { x: s.left + el.clientWidth / 2, y: s.top + el.clientHeight / 2 } : { x: 0, y: 0 };
    setView({ zoom: next, part: partAt(at ?? middle), to: null });
  }

  /** Zooms with `part` of the picture kept at `at` (a point on the screen): a pinch. */
  function pinchTo(next: number, part: Point, at: Point) {
    const s = stage.current?.getBoundingClientRect();
    if (!s) return;
    latest.current = next;
    setView({ zoom: next, part, to: { x: at.x - s.left, y: at.y - s.top } });
  }

  // Only a zoom or a pinch moves the picture: a new live frame keeps it where it is.
  useLayoutEffect(() => {
    const el = stage.current, pic = el?.querySelector("img");
    if (!el || !pic) return;
    const s = el.getBoundingClientRect(), p = pic.getBoundingClientRect();
    const to = view.to ?? { x: el.clientWidth / 2, y: el.clientHeight / 2 };
    el.scrollLeft += p.left - s.left + p.width * view.part.x - to.x;
    el.scrollTop += p.top - s.top + p.height * view.part.y - to.y;
  }, [view]);

  return { stage, zoom: view.zoom, latest, changeZoom, pinchTo, partAt, reset: () => changeZoom(100) };
}

/** Safari's own event for a pinch, on a trackpad and on an iPhone. */
type GestureEvent = Event & { scale: number; clientX: number; clientY: number };

/**
 * Pinch to zoom on a trackpad and with two fingers; what is between the fingers stays there. `area` is the whole window
 * round the picture: a pinch anywhere in it never zooms the board's page, and one on the picture zooms the picture.
 * React's own wheel and touch listeners are passive, so they couldn't stop the page's zoom.
 */
export function usePinch(area: RefObject<HTMLElement | null>, zoomer: Zoomer) {
  const now = useRef(zoomer);
  now.current = zoomer;
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const onPicture = (t: EventTarget | null) => !!now.current.stage.current?.contains(t as Node);
    // Where a pinch began: the zoom then, and the part of the picture under it.
    let fingers: { apart: number; zoom: number; part: Point } | null = null;
    let turn: { at: Point; when: number; part: Point } | null = null;
    let gesture: { zoom: number; part: Point } | null = null;

    // Chrome, Edge and Firefox send a trackpad pinch as a wheel with ctrlKey (Ctrl and a mouse wheel does the same).
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) { turn = null; return; }
      e.preventDefault();
      if (!onPicture(e.target)) return;
      const z = now.current, at = { x: e.clientX, y: e.clientY };
      // One pinch is many small steps: all keep the part the first one had. A picture still narrower than the window
      // can't hold it in place, and gets it back there once it is wider.
      const same = turn && e.timeStamp - turn.when < 250 && isTap(at.x - turn.at.x, at.y - turn.at.y, 1);
      turn = { at, when: e.timeStamp, part: same ? turn!.part : z.partAt(at) };
      z.pinchTo(wheelZoom(z.latest.current, e.deltaY), turn.part, at);
    };

    const spread = ({ touches: [a, b] }: TouchEvent) => ({
      apart: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1,
      at: { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 },
    });
    // Also when a third finger comes or goes: the pinch starts again from here.
    const touch = (e: TouchEvent) => {
      fingers = null;
      if (e.touches.length !== 2 || ![...e.touches].every((t) => onPicture(t.target))) return;
      if (e.cancelable) e.preventDefault();
      const { apart, at } = spread(e), z = now.current;
      fingers = { apart, zoom: z.latest.current, part: z.partAt(at) };
    };
    const move = (e: TouchEvent) => {
      if (!fingers || e.touches.length !== 2) return;
      if (e.cancelable) e.preventDefault();
      const { apart, at } = spread(e);
      now.current.pinchTo(pinchZoom(fingers.zoom, apart / fingers.apart), fingers.part, at);
    };

    const gestureStart = (ev: Event) => {
      const e = ev as GestureEvent;
      e.preventDefault();
      // An iPhone sends touches too: those do it.
      gesture = fingers || !onPicture(e.target) ? null
        : { zoom: now.current.latest.current, part: now.current.partAt({ x: e.clientX, y: e.clientY }) };
    };
    const gestureChange = (ev: Event) => {
      const e = ev as GestureEvent;
      e.preventDefault();
      if (gesture && !fingers) now.current.pinchTo(pinchZoom(gesture.zoom, e.scale), gesture.part, { x: e.clientX, y: e.clientY });
    };

    const active = { passive: false };
    el.addEventListener("wheel", wheel, active);
    el.addEventListener("touchstart", touch, active);
    el.addEventListener("touchmove", move, active);
    el.addEventListener("touchend", touch, active);
    el.addEventListener("touchcancel", touch, active);
    el.addEventListener("gesturestart", gestureStart, active);
    el.addEventListener("gesturechange", gestureChange, active);
    return () => {
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("touchstart", touch);
      el.removeEventListener("touchmove", move);
      el.removeEventListener("touchend", touch);
      el.removeEventListener("touchcancel", touch);
      el.removeEventListener("gesturestart", gestureStart);
      el.removeEventListener("gesturechange", gestureChange);
    };
  }, []);
}

/**
 * The picture in its scrolling stage, which fills the room it gets. With `photo` a tap on the picture switches between
 * whole and its real size; `onTap` hears a tap or click on it (never a drag, a scroll or a pinch).
 */
export function ZoomStage({ zoomer, src, alt, label, className, photo, onTap, onError }: {
  zoomer: Zoomer; src: string; alt: string; label: string; className: string; photo?: boolean; onTap?: () => void; onError?: () => void;
}) {
  const { stage, zoom, changeZoom } = zoomer;
  const [loaded, setLoaded] = useState({ src: "", ratio: 1 });
  const { ratio } = loaded;
  // Another photo has another shape: until it has loaded, the style sheet fits it. A live frame has the last one's.
  const sized = photo ? loaded.src === src : !!loaded.src;
  const drag = useRef({ x: 0, y: 0 });
  const tap = useRef<{ x: number; y: number } | null>(null);

  return (
    <div ref={stage} className={className} tabIndex={photo ? undefined : 0} role="region" aria-label={label}
      onPointerDown={e => {
        const onPicture = e.target !== e.currentTarget && e.button === 0;
        tap.current = onPicture && e.isPrimary ? { x: e.clientX, y: e.clientY } : null;
        if (zoom === 100 || e.pointerType === "touch" || !onPicture) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX + e.currentTarget.scrollLeft, y: e.clientY + e.currentTarget.scrollTop };
      }}
      onPointerMove={e => {
        if (tap.current && !isTap(e.clientX - tap.current.x, e.clientY - tap.current.y)) tap.current = null;
        if (e.pointerType === "touch" || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        e.currentTarget.scrollLeft = drag.current.x - e.clientX;
        e.currentTarget.scrollTop = drag.current.y - e.clientY;
      }}
      onPointerCancel={() => { tap.current = null; }}
      onClick={photo || onTap ? e => {
        const pic = e.currentTarget.querySelector("img");
        if (!tap.current || !pic || !sized) return;
        tap.current = null;
        onTap?.();
        if (!photo) return;
        if (zoom > 100) return changeZoom(100);
        changeZoom(realZoom(pic.naturalWidth, pic.getBoundingClientRect().width), { x: e.clientX, y: e.clientY });
      } : undefined}>
      <img key={photo ? src : undefined} draggable={false} alt={alt} src={src} onError={onError}
        onLoad={({ currentTarget: img }) => setLoaded({ src, ratio: img.naturalWidth / img.naturalHeight || 1 })}
        style={sized ? { width: `min(${zoom}cqw, ${zoom * ratio}cqh)`, cursor: zoom > 100 ? "grab" : undefined } : undefined} />
    </div>
  );
}

export function ZoomSlider({ zoomer: { zoom, changeZoom } }: { zoomer: Zoomer }) {
  return (
    <div className="zoom-bar">
      <input type="range" aria-label="Zoom" min={100} max={MAX_ZOOM} step={10} value={zoom}
        aria-valuetext={`${Math.round(zoom)}%`} onChange={e => changeZoom(e.currentTarget.valueAsNumber)} />
      <strong>{Math.round(zoom)}%</strong>
      <button className="btn" type="button" onClick={() => changeZoom(100)}>Fit</button>
    </div>
  );
}
