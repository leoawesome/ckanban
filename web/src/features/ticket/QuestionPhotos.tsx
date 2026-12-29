import { useState } from "react";
import { ImageIcon } from "../../components/icons";
import { PhotoViewer } from "../../components/PhotoViewer";
import { thumbnails } from "./formPhotos";

/**
 * A question's photos (mockup a): up to 4 square thumbnails under the question, each showing the
 * whole picture (`.whole`; chat photos and Send cards fill the square), "+N" on the 4th when there are more.
 * A tap opens them full size in the board (components/PhotoViewer.tsx); closing it goes back to the form as it was, since the
 * viewer lives in this component and the form keeps its own state. A photo that won't load shows a small placeholder.
 */
export function QuestionPhotos({ photos, label }: { photos: string[]; /** Whose they are, for screen readers, where they aren't the question's own. */ label?: string }) {
  const [open, setOpen] = useState<number | null>(null);
  // Photos that failed to load (by link), shared by the thumbnails and the viewer.
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set());
  const fail = (src: string) => setBroken((s) => (s.has(src) ? s : new Set(s).add(src)));
  if (!photos.length) return null;
  return (
    <div className="qphotos whole" role={label && "group"} aria-label={label}>
      <PhotoThumbs photos={photos} broken={broken} onOpen={setOpen} onBroken={fail} />
      {open !== null && <PhotoViewer photos={photos} start={open} broken={broken} onBroken={fail} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** The thumbnail buttons: a placeholder for a photo in `broken`, "+N" on the last one when there are more. */
export function PhotoThumbs({ photos, names, broken, onOpen, onBroken }: {
  photos: string[];
  /** The pictures' file names, for the tooltip and screen readers. */
  names?: string[];
  broken: ReadonlySet<string>;
  onOpen: (at: number) => void;
  onBroken: (src: string) => void;
}) {
  const { shown, more } = thumbnails(photos);
  return (
    <>
      {shown.map((src, i) => (
        <button key={`${i}:${src}`} type="button" className="qthumb" title={names?.[i]} onClick={() => onOpen(i)}
          aria-label={`Open photo ${i + 1} of ${photos.length}${names?.[i] ? `, ${names[i]}` : ""}${broken.has(src) ? " (couldn't load)" : ""}`}>
          {broken.has(src)
            ? <span className="qthumb-broken" aria-hidden><ImageIcon size={20} /></span>
            : <img src={src} alt="" loading="lazy" decoding="async" onError={() => onBroken(src)} />}
          {i === shown.length - 1 && more > 0 && <span className="qthumb-more" aria-hidden>+{more}</span>}
        </button>
      ))}
    </>
  );
}
