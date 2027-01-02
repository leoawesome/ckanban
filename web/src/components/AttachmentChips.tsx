import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { draftAttachments, fileKind, formatSize, type DraftFile, type DraftPhoto } from "../lib/attachText";
import { incompletePhotos } from "../lib/chatUploads";
import { reducedMotion } from "../lib/motion";
import { ImageIcon } from "./icons";
import { PhotoViewer } from "./PhotoViewer";
import type { useImagePaste } from "../lib/imagePaste";

/** "PDF · 2.4 MB" once the size is known, else just the type. */
function useSizeLine(stored: string | null, type: string): string {
  const [size, setSize] = useState<number | null>(null);
  useEffect(() => {
    if (!stored) return;
    let live = true;
    void api.attachmentSize(stored).then((n) => { if (live) setSize(n); });
    return () => { live = false; };
  }, [stored]);
  return size === null ? type : `${type} · ${formatSize(size)}`;
}

function Chip({ file, failed, onRemove }: { file: DraftFile; failed?: boolean; onRemove: () => void }) {
  const uploading = file.state === "uploading" && !failed;
  const kind = fileKind(file.name);
  const sizeLine = useSizeLine(file.state === "done" ? file.stored : null, kind.type);
  return (
    <div className={`file-card${uploading ? " uploading" : ""}`}>
      <span className={`file-tile ${kind.cls}`}>{kind.tile}</span>
      <span className="file-meta">
        <span className="file-name" title={file.name}>{file.name}</span>
        {uploading ? <span className="file-bar"><i /></span> : <span className="file-size">{failed ? "Didn't upload" : sizeLine}</span>}
      </span>
      <button type="button" className="file-btn" title={uploading ? "Cancel upload" : "Remove"}
        aria-label={uploading ? `Cancel uploading ${file.name}` : `Remove ${file.name}`}
        onMouseDown={(e) => e.preventDefault()} onClick={onRemove}>✕</button>
    </div>
  );
}

/**
 * A photo in the box (mockup a): a square tile that opens the viewer, and a ✕ (44px to tap, a small dot to see) that
 * drops its line from the text. While it uploads the tile is dimmed with a moving bar and its ✕ cancels the upload.
 * A photo that arrived incomplete keeps its tile, with the words beside it.
 */
function PhotoTile({ photo, failed, n, broken, locked, onOpen, onRemove, onBroken }: {
  photo: DraftPhoto;
  failed?: boolean;
  n: number;
  broken: boolean;
  locked?: boolean;
  onOpen: () => void;
  onRemove: () => void;
  onBroken: (src: string) => void;
}) {
  const uploading = photo.state === "uploading" && !failed;
  const noteId = useId();
  const incomplete = photo.state === "done" && incompletePhotos.has(photo.src);
  const tile = (
    <div className={`draft-photo${uploading ? " uploading" : ""}`}>
      {photo.state === "uploading"
        ? <div className="qthumb draft-thumb" role="img" aria-label={uploading ? `Photo ${n}, uploading` : `Photo ${n}`}>
            <span className="qthumb-broken" aria-hidden><ImageIcon size={20} /></span>
            {uploading && <span className="file-bar" aria-hidden><i /></span>}
          </div>
        : <button type="button" className="qthumb draft-thumb"
            // iPhone Safari doesn't focus a tapped button: focus it, so closing the viewer brings focus back here.
            onClick={(e) => { e.currentTarget.focus(); onOpen(); }}
            aria-describedby={incomplete ? noteId : undefined}
            aria-label={`Open photo ${n}${broken ? " (couldn't load)" : ""}`} title="Show full size">
            {broken
              ? <span className="qthumb-broken" aria-hidden><ImageIcon size={20} /></span>
              : <img src={photo.src} alt="" decoding="async" onError={() => onBroken(photo.src)} />}
          </button>}
      <button type="button" className="draft-photo-x" disabled={locked} title={uploading ? "Cancel upload" : "Remove photo"}
        aria-label={uploading ? `Cancel uploading photo ${n}` : `Remove photo ${n}`}
        onMouseDown={(e) => e.preventDefault()} onClick={onRemove}><span aria-hidden>✕</span></button>
    </div>
  );
  if (!incomplete && !failed) return tile;
  return (
    <div className="draft-photo-row">
      {tile}
      <span className="draft-photo-note" id={noteId} role="status">{failed ? "Didn't upload" : "This photo is incomplete. Pick it again, or send it as it is."}</span>
    </div>
  );
}

/** Room kept beside a card that slides into view, so the one next to it peeks in. */
const PEEK_PX = 24;

/**
 * The row's own scrolling. A file added to it slides into view; a draft that opens with its files starts at the first, and
 * an upload that ends or a ✕ moves nothing. After a ✕ by keyboard the focus goes to the next file, or the one before it.
 */
function useRow(tokens: string[]) {
  const row = useRef<HTMLDivElement>(null);
  const had = useRef(tokens);
  const refocus = useRef<number | null>(null);
  useLayoutEffect(() => {
    const before = had.current;
    had.current = tokens;
    const el = row.current;
    if (!el) return;
    if (refocus.current !== null && tokens.length < before.length) {
      const card = el.children[Math.min(refocus.current, tokens.length - 1)];
      card?.querySelector<HTMLElement>(".file-btn, .draft-photo-x")?.focus();
    }
    refocus.current = null;
    if (!before.length || tokens.length <= before.length) return;
    const added = tokens.findLastIndex((t) => !before.includes(t));
    const card = el.children[added < 0 ? tokens.length - 1 : added];
    if (!card) return;
    const c = card.getBoundingClientRect(), r = el.getBoundingClientRect();
    const left = c.right > r.right - PEEK_PX ? c.right - r.right + PEEK_PX : c.left < r.left + PEEK_PX ? c.left - r.left - PEEK_PX : 0;
    if (left) el.scrollBy({ left, behavior: reducedMotion() ? "auto" : "smooth" });
  }, [tokens.join("\n")]);
  /** Call before the ✕ of the card at `i` does its work. */
  const removing = (i: number) => {
    refocus.current = row.current?.children[i]?.contains(document.activeElement) ? i : null;
  };
  return { row, removing };
}

/**
 * With a message box, in the order their lines appear in the text: a square tile for each photo (a tap opens the
 * viewer with the box's photos) and a chip for each other file. ✕ removes the line from the text or cancels the upload.
 * One row that slides sideways, so many files never push the box's button off the screen.
 */
export function AttachmentChips({ text, images, locked }: { text: string; images: Pick<ReturnType<typeof useImagePaste>, "remove"> & { failed?: ReadonlySet<string> }; /** The box is off: nothing can be taken out. */ locked?: boolean }) {
  const [open, setOpen] = useState<number | null>(null);
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set());
  const fail = (src: string) => setBroken((s) => (s.has(src) ? s : new Set(s).add(src)));
  const items = draftAttachments(text);
  const tokens = items.map((a) => (a.kind === "file" ? a.file.token : a.photo.token));
  const { row, removing } = useRow(tokens);
  if (!items.length) return null;
  // The viewer steps through the photos that are uploaded; a tile's number counts every photo in the box.
  const ready = items.flatMap((a) => (a.kind === "photo" && a.photo.state === "done" ? [a.photo.src] : []));
  const seen = new Map<string, number>();
  let photoN = 0;
  let readyN = 0;
  return (
    <div className="draft-files">
      <div className="draft-row" ref={row} role="group" aria-label="Attached files">
        {items.map((a, i) => {
          const token = tokens[i];
          // The same file can be in the text twice. Not its place in the row: that changes when one before it goes.
          const nth = seen.get(token) ?? 0;
          seen.set(token, nth + 1);
          const key = `${token}-${nth}`;
          const remove = () => { removing(i); images.remove(token); };
          const failed = images.failed?.has(token);
          if (a.kind === "file") return <Chip key={key} failed={failed} file={a.file} onRemove={remove} />;
          const p = a.photo;
          const n = ++photoN;
          // Its own place among the uploaded photos.
          const at = p.state === "done" ? readyN++ : -1;
          return <PhotoTile key={key} failed={failed} photo={p} n={n} locked={locked} broken={p.state === "done" && broken.has(p.src)} onBroken={fail}
            onOpen={() => at >= 0 && setOpen(at)} onRemove={remove} />;
        })}
      </div>
      {open !== null && ready.length > 0 && <PhotoViewer photos={ready} start={Math.min(open, ready.length - 1)} broken={broken} onBroken={fail} onClose={() => setOpen(null)} />}
    </div>
  );
}
