import { useEffect, useId, useState } from "react";
import { api } from "../lib/api";
import { draftAttachments, fileKind, formatSize, type DraftFile, type DraftPhoto } from "../lib/attachText";
import { incompletePhotos } from "../lib/chatUploads";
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

function Chip({ file, onRemove }: { file: DraftFile; onRemove: () => void }) {
  const kind = fileKind(file.name);
  const sizeLine = useSizeLine(file.state === "done" ? file.stored : null, kind.type);
  return (
    <div className={`file-card${file.state === "uploading" ? " uploading" : ""}`}>
      <span className={`file-tile ${kind.cls}`}>{kind.tile}</span>
      <span className="file-meta">
        <span className="file-name" title={file.name}>{file.name}</span>
        {file.state === "uploading" ? <span className="file-bar"><i /></span> : <span className="file-size">{sizeLine}</span>}
      </span>
      <button type="button" className="file-btn" title={file.state === "uploading" ? "Cancel upload" : "Remove"}
        aria-label={file.state === "uploading" ? `Cancel uploading ${file.name}` : `Remove ${file.name}`}
        onMouseDown={(e) => e.preventDefault()} onClick={onRemove}>✕</button>
    </div>
  );
}

/**
 * A photo in the box (mockup a): a square tile that opens the viewer, and a ✕ (44px to tap, a small dot to see) that
 * drops its line from the text. While it uploads the tile is dimmed with a moving bar and its ✕ cancels the upload.
 * A photo that arrived incomplete keeps its tile, on a line of its own with the words beside it.
 */
function PhotoTile({ photo, n, broken, locked, onOpen, onRemove, onBroken }: {
  photo: DraftPhoto;
  n: number;
  broken: boolean;
  locked?: boolean;
  onOpen: () => void;
  onRemove: () => void;
  onBroken: (src: string) => void;
}) {
  const uploading = photo.state === "uploading";
  const noteId = useId();
  const incomplete = photo.state === "done" && incompletePhotos.has(photo.src);
  const tile = (
    <div className={`draft-photo${uploading ? " uploading" : ""}`}>
      {photo.state === "uploading"
        ? <div className="qthumb draft-thumb" role="img" aria-label={`Photo ${n}, uploading`}>
            <span className="qthumb-broken" aria-hidden><ImageIcon size={20} /></span>
            <span className="file-bar" aria-hidden><i /></span>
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
  if (!incomplete) return tile;
  return (
    <div className="draft-photo-row">
      {tile}
      <span className="draft-photo-note" id={noteId} role="status">This photo is incomplete. Pick it again, or send it as it is.</span>
    </div>
  );
}

/**
 * Under a message box, in the order their lines appear in the text: a square tile for each photo (a tap opens the
 * viewer with the box's photos) and a chip for each other file. ✕ removes the line from the text or cancels the upload.
 */
export function AttachmentChips({ text, images, locked }: { text: string; images: Pick<ReturnType<typeof useImagePaste>, "remove">; /** The box is off: nothing can be taken out. */ locked?: boolean }) {
  const [open, setOpen] = useState<number | null>(null);
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set());
  const fail = (src: string) => setBroken((s) => (s.has(src) ? s : new Set(s).add(src)));
  const items = draftAttachments(text);
  if (!items.length) return null;
  // The viewer steps through the photos that are uploaded; a tile's number counts every photo in the box.
  const ready = items.flatMap((a) => (a.kind === "photo" && a.photo.state === "done" ? [a.photo.src] : []));
  let photoN = 0;
  let readyN = 0;
  return (
    <div className="file-cards draft-files">
      {items.map((a, i) => {
        if (a.kind === "file") return <Chip key={`${a.file.token}-${i}`} file={a.file} onRemove={() => images.remove(a.file.token)} />;
        const p = a.photo;
        const n = ++photoN;
        // Its own place among the uploaded photos (the same photo can be in the text twice).
        const at = p.state === "done" ? readyN++ : -1;
        return <PhotoTile key={`${p.token}-${i}`} photo={p} n={n} locked={locked} broken={p.state === "done" && broken.has(p.src)} onBroken={fail}
          onOpen={() => at >= 0 && setOpen(at)} onRemove={() => images.remove(p.token)} />;
      })}
      {open !== null && ready.length > 0 && <PhotoViewer photos={ready} start={Math.min(open, ready.length - 1)} broken={broken} onBroken={fail} onClose={() => setOpen(null)} />}
    </div>
  );
}
