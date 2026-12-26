import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useFrameOver } from "../app/ticketFrame";
import { Modal } from "./Modal";
import { ChevronLeftIcon, ChevronRightIcon, ExternalIcon, ImageIcon } from "./icons";
import { ZoomSlider, ZoomStage, useZoom } from "./ZoomPicture";
import { photoTitle, stepPhoto, swipeStep } from "../lib/photoSteps";

/** How far one press of an arrow key moves an enlarged photo, in px. */
const KEY_STEP = 80;

/**
 * Photos full size inside the board (question form, message boxes, chat history): previous and next (buttons, ← →, a
 * swipe), a tap or the slider makes the photo bigger (then a swipe and the arrow keys move it), Open original in a new tab. `broken` / `onBroken` share failed loads with thumbnails; without them the
 * viewer keeps its own list. Modal puts focus back on what opened it when it closes.
 */
export function PhotoViewer({ photos, names, start, broken, onBroken, onClose }: {
  photos: string[];
  /** The files' names, where they are known: the title says them. */
  names?: string[];
  start: number;
  broken?: ReadonlySet<string>;
  onBroken?: (src: string) => void;
  onClose: () => void;
}) {
  useFrameOver("window");
  const [at, setAt] = useState(start);
  const [ownBroken, setOwnBroken] = useState<ReadonlySet<string>>(() => new Set());
  const failed = broken ?? ownBroken;
  const fail = onBroken ?? ((s: string) => setOwnBroken((b) => (b.has(s) ? b : new Set(b).add(s))));
  const count = photos.length;
  const src = photos[Math.min(at, count - 1)];
  const zoomer = useZoom();
  const { zoom, stage } = zoomer;
  const go = (by: number) => { zoomer.reset(); setAt((i) => stepPhoto(i, by, count)); };
  const name = names?.[Math.min(at, count - 1)];
  const label = name ?? photoTitle(at, count);
  const touch = useRef<{ x: number; y: number } | null>(null);
  if (!src) return null;
  return createPortal(
    // Clicks and keys here must not reach what opened it (the form's keys pick options; a message box or chat has its own).
    <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <Modal title={label} subtitle={name && count > 1 ? `${at + 1} of ${count}` : undefined} onClose={onClose} wide className="photo-modal" focusDialog
        onKeys={(e) => {
          // On the slider the arrow keys are the slider's.
          if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).tagName === "INPUT") return;
          if (zoom > 100) {
            const [x, y] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key] ?? [0, 0];
            if (!stage.current || (!x && !y)) return;
            e.preventDefault();
            stage.current.scrollLeft += x * KEY_STEP;
            stage.current.scrollTop += y * KEY_STEP;
            return;
          }
          if (count < 2) return;
          if (e.key === "ArrowLeft") { e.preventDefault(); go(-1); }
          else if (e.key === "ArrowRight") { e.preventDefault(); go(1); }
        }}>
        <div className="photo-stage"
          onTouchStart={(e) => { const t = e.touches[0]; touch.current = t && e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null; }}
          onTouchCancel={() => { touch.current = null; }}
          onTouchEnd={(e) => {
            const s = touch.current, t = e.changedTouches[0];
            touch.current = null;
            if (!s || !t || count < 2 || zoom > 100) return;
            const by = swipeStep(t.clientX - s.x, t.clientY - s.y);
            if (by) go(by);
          }}>
          {failed.has(src)
            ? <div className="photo-broken"><ImageIcon size={20} /><span>This photo couldn't be loaded.</span></div>
            : <ZoomStage zoomer={zoomer} photo src={src} alt={label} label="Photo" className={`photo-scroll ${zoom > 100 ? "big" : ""}`} onError={() => fail(src)} />}
          {count > 1 && <>
            <button type="button" className="photo-nav prev" onClick={() => go(-1)} aria-label="Previous photo"><ChevronLeftIcon size={20} /></button>
            <button type="button" className="photo-nav next" onClick={() => go(1)} aria-label="Next photo"><ChevronRightIcon size={20} /></button>
          </>}
        </div>
        {!failed.has(src) && <ZoomSlider zoomer={zoomer} />}
        <div className="photo-foot">
          <a className="btn ghost small" href={src} target="_blank" rel="noopener noreferrer">
            <ExternalIcon size={14} /> Open original
          </a>
        </div>
      </Modal>
    </div>,
    document.body,
  );
}
