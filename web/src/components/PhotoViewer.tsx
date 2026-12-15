import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Modal } from "./Modal";
import { ChevronLeftIcon, ChevronRightIcon, ExternalIcon, ImageIcon } from "./icons";
import { photoTitle, stepPhoto, swipeStep } from "../lib/photoSteps";

/**
 * Photos full size inside the board (question form, message boxes, chat history): previous and next (buttons, ← →, a
 * swipe), Open original in a new tab. `broken` / `onBroken` share failed loads with thumbnails; without them the
 * viewer keeps its own list. Modal puts focus back on what opened it when it closes.
 */
export function PhotoViewer({ photos, start, broken, onBroken, onClose }: {
  photos: string[];
  start: number;
  broken?: ReadonlySet<string>;
  onBroken?: (src: string) => void;
  onClose: () => void;
}) {
  const [at, setAt] = useState(start);
  const [ownBroken, setOwnBroken] = useState<ReadonlySet<string>>(() => new Set());
  const failed = broken ?? ownBroken;
  const fail = onBroken ?? ((s: string) => setOwnBroken((b) => (b.has(s) ? b : new Set(b).add(s))));
  const count = photos.length;
  const src = photos[Math.min(at, count - 1)];
  const go = (by: number) => setAt((i) => stepPhoto(i, by, count));
  const touch = useRef<{ x: number; y: number } | null>(null);
  if (!src) return null;
  return createPortal(
    // Clicks and keys here must not reach what opened it (the form's keys pick options; a message box or chat has its own).
    <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <Modal title={photoTitle(at, count)} onClose={onClose} wide className="photo-modal" focusDialog
        onKeys={(e) => {
          if (count < 2 || e.metaKey || e.ctrlKey || e.altKey) return;
          if (e.key === "ArrowLeft") { e.preventDefault(); go(-1); }
          else if (e.key === "ArrowRight") { e.preventDefault(); go(1); }
        }}>
        <div className="photo-stage"
          onTouchStart={(e) => { const t = e.touches[0]; touch.current = t ? { x: t.clientX, y: t.clientY } : null; }}
          onTouchEnd={(e) => {
            const s = touch.current, t = e.changedTouches[0];
            touch.current = null;
            if (!s || !t || count < 2) return;
            const by = swipeStep(t.clientX - s.x, t.clientY - s.y);
            if (by) go(by);
          }}>
          {failed.has(src)
            ? <div className="photo-broken"><ImageIcon size={20} /><span>This photo couldn't be loaded.</span></div>
            : <img key={src} src={src} alt={photoTitle(at, count)} onError={() => fail(src)} />}
          {count > 1 && <>
            <button type="button" className="photo-nav prev" onClick={() => go(-1)} aria-label="Previous photo"><ChevronLeftIcon size={20} /></button>
            <button type="button" className="photo-nav next" onClick={() => go(1)} aria-label="Next photo"><ChevronRightIcon size={20} /></button>
          </>}
        </div>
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
