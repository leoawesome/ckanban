import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Modal } from "../../components/Modal";
import { ChevronLeftIcon, ChevronRightIcon, ExternalIcon, ImageIcon } from "../../components/icons";
import { photoTitle, stepPhoto, swipeStep, thumbnails } from "./formPhotos";

/**
 * A question's photos (mockup a): up to 4 square thumbnails under the question, "+N" on the 4th when there are more.
 * A tap opens them full size in the board (PhotoViewer); closing it goes back to the form as it was, since the
 * viewer lives in this component and the form keeps its own state. A photo that won't load shows a small placeholder.
 */
export function QuestionPhotos({ photos }: { photos: string[] }) {
  const [open, setOpen] = useState<number | null>(null);
  // Photos that failed to load (by link), shared by the thumbnails and the viewer.
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set());
  const fail = (src: string) => setBroken((s) => (s.has(src) ? s : new Set(s).add(src)));
  if (!photos.length) return null;
  return (
    <div className="qphotos">
      <PhotoThumbs photos={photos} broken={broken} onOpen={setOpen} onBroken={fail} />
      {open !== null && <PhotoViewer photos={photos} start={open} broken={broken} onBroken={fail} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** The thumbnail buttons: a placeholder for a photo in `broken`, "+N" on the last one when there are more. */
export function PhotoThumbs({ photos, broken, onOpen, onBroken }: {
  photos: string[];
  broken: ReadonlySet<string>;
  onOpen: (at: number) => void;
  onBroken: (src: string) => void;
}) {
  const { shown, more } = thumbnails(photos);
  return (
    <>
      {shown.map((src, i) => (
        <button key={`${i}:${src}`} type="button" className="qthumb" onClick={() => onOpen(i)}
          aria-label={`Open photo ${i + 1} of ${photos.length}${broken.has(src) ? " (couldn't load)" : ""}`}>
          {broken.has(src)
            ? <span className="qthumb-broken" aria-hidden><ImageIcon size={20} /></span>
            : <img src={src} alt="" loading="lazy" decoding="async" onError={() => onBroken(src)} />}
          {i === shown.length - 1 && more > 0 && <span className="qthumb-more" aria-hidden>+{more}</span>}
        </button>
      ))}
    </>
  );
}

/** The photos full size inside the board: previous and next (buttons, ← →, a swipe), Open original in a new tab. */
function PhotoViewer({ photos, start, broken, onBroken, onClose }: {
  photos: string[];
  start: number;
  broken: ReadonlySet<string>;
  onBroken: (src: string) => void;
  onClose: () => void;
}) {
  const [at, setAt] = useState(start);
  const count = photos.length;
  const src = photos[at];
  const go = (by: number) => setAt((i) => stepPhoto(i, by, count));
  const touch = useRef<{ x: number; y: number } | null>(null);
  return createPortal(
    // Clicks and keys here must not reach the form (its keys pick options and change steps).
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
          {broken.has(src)
            ? <div className="photo-broken"><ImageIcon size={20} /><span>This photo couldn't be loaded.</span></div>
            : <img key={src} src={src} alt={photoTitle(at, count)} onError={() => onBroken(src)} />}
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
