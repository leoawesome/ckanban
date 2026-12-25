import { useEffect, useMemo, useRef, useState } from "react";
import { api, type SendCard, type Ticket } from "../../lib/api";
import { baseName } from "../../lib/share";
import { sentTime } from "../../lib/time";
import { splitFileName } from "./filePaths";
import { FileIcon } from "../../components/icons";
import { PhotoViewer } from "../../components/PhotoViewer";
import { isPicture, THUMB_MAX_BYTES } from "../files/fileCards";
import { fileIcon } from "../files/fileIcon";
import { recentOutputs } from "../files/outputsOnce";
import { thumbnails } from "../ticket/formPhotos";
import { PhotoThumbs } from "../ticket/QuestionPhotos";
import { placeTime } from "./sendCards";
import { listing, sendFiles, type Listing, type SendFile } from "./sendFiles";

const LOADING: Listing = { files: [], state: "loading" };
/** Several cards of one task ask for its list once. */
const REUSE_MS = 5000;
/** After a new message a list from before it won't do, only one that another card asked for in the same moment. */
const SAME_MOMENT_MS = 100;
/** The AI writes a file and then offers it: this close together is no change. */
const CHANGE_MS = 5000;

/**
 * What goes out with a message: its pictures as one row of thumbnails (a tap opens the photo viewer), any other file as
 * a row with Open, and "File not found" beside one that isn't there. While the message waits for his Send, one line says
 * that a file was written again after he was asked (Send takes the file as it is then). Only files in Outputs (sendFiles.ts); the rest are names.
 */
export function SendAttachments({ slug, ticket, card, outputs, onOpen }: {
  slug: string;
  ticket: Pick<Ticket, "id" | "outputDir">;
  card: SendCard;
  /** This ticket's Outputs, as the chat knows them. */
  outputs: Listing;
  /** Open a file by its full path; `of`: the ticket whose Outputs hold it. */
  onOpen: (path: string, of: string) => void;
}) {
  const files = sendFiles(card, ticket);
  const task = files.find((f) => f.of && f.of !== ticket.id)?.of;
  const [theirs, setTheirs] = useState(LOADING);
  // The chat reads its own list again with every new message; the task's goes along.
  const seen = useRef(outputs.files);
  useEffect(() => {
    if (!task) return;
    let live = true;
    const goesOn = seen.current !== outputs.files;
    seen.current = outputs.files;
    recentOutputs(slug, task, goesOn ? SAME_MOMENT_MS : REUSE_MS).then((l) => { if (live) setTheirs(listing(l)); }, () => { if (live) setTheirs({ files: [], state: "unsure" }); });
    return () => { live = false; };
    // A changed message, or another state of it: look again, a missing file may be there now.
  }, [slug, task, card.version, card.state, outputs.files]);
  const byName = useMemo(() => new Map(outputs.files.map((f) => [f.name, f])), [outputs.files]);
  const byTheirName = useMemo(() => new Map(theirs.files.map((f) => [f.name, f])), [theirs]);
  // Pictures that didn't load, by address (a changed file has another one).
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set());
  const fail = (src: string) => setBroken((s) => (s.has(src) ? s : new Set(s).add(src)));
  // The addresses as they were at the tap: a list that changes meanwhile must not shift them.
  const [viewing, setViewing] = useState<{ photos: string[]; names: string[]; at: number } | null>(null);

  const photos: { src: string; name: string }[] = [], rows: (SendFile & { missing: boolean })[] = [], names: SendFile[] = [];
  const rewritten: { name: string; at: string }[] = [], askedAt = Date.parse(placeTime(card));
  let waiting = 0;
  for (const f of files) {
    if (!f.of || !f.name) { names.push(f); continue; }
    const mine = f.of === ticket.id, { state } = mine ? outputs : theirs;
    const there = (mine ? byName : byTheirName).get(f.name);
    if (there && card.state === "waiting" && Date.parse(there.updatedAt) - askedAt > CHANGE_MS) rewritten.push({ name: baseName(f.name), at: there.updatedAt });
    const url = api.outputUrl(slug, f.of, f.name);
    const src = there ? `${url}?v=${encodeURIComponent(there.updatedAt)}` : url;
    if (!isPicture(f.name)) rows.push({ ...f, missing: !there && state === "ready" });
    else if (there ? there.size <= THUMB_MAX_BYTES : state === "unsure" && !broken.has(src)) photos.push({ src, name: baseName(f.name) });
    else if (!there && state === "loading") waiting++;
    else rows.push({ ...f, missing: !there });
  }
  if (!files.length) return null;
  const srcs = photos.map((p) => p.src), titles = photos.map((p) => p.name);
  const last = rewritten.map((f) => f.at).sort().at(-1);
  const one = rewritten.length === 1;
  return (
    <div className="send-attach" role="group" aria-label="Attachments">
      {srcs.length + waiting > 0 && (
        <div className="qphotos">
          <PhotoThumbs photos={srcs} names={titles} broken={broken} onBroken={fail} onOpen={(at) => setViewing({ photos: srcs, names: titles, at })} />
          {/* Their place, until the list says which are there: Send doesn't move under the finger. */}
          {!srcs.length && thumbnails(Array<string>(waiting).fill("")).shown.map((_, i) => <span key={i} className="qthumb" aria-hidden />)}
        </div>
      )}
      {rows.map((f, i) => {
        const cut = splitFileName(baseName(f.path));
        return (
          <div key={`${i}:${f.path}`} className="chat-file">
            {fileIcon(f.path)}
            <b title={f.path}><span className="cut-file"><span className="cut-stem">{cut.stem}</span><span className="cut-tail">{cut.tail}</span></span></b>
            {f.missing ? <span className="send-missing">File not found</span> : (
              <span className="chat-file-actions">
                <button type="button" className="btn small view" aria-label={`Open ${baseName(f.path)}`} onClick={() => onOpen(f.path, f.of!)}>Open</button>
              </span>
            )}
          </div>
        );
      })}
      {names.length > 0 && <ul className="send-files">{names.map((f, i) => <li key={`${i}:${f.path}`} title={f.path}><FileIcon size={14} aria-hidden /> <span>{baseName(f.path)}</span></li>)}</ul>}
      {last && (
        <div className="send-note warn" role="status">
          {!one ? `${rewritten.length} files` : files.length > 1 ? rewritten[0]!.name : "The file"} changed{one ? "" : ", the last"} at {sentTime(last).text}, after you were asked. Open {one ? "it" : "them"} before you send.
        </div>
      )}
      {viewing && <PhotoViewer photos={viewing.photos} names={viewing.names} start={viewing.at} broken={broken} onBroken={fail} onClose={() => setViewing(null)} />}
    </div>
  );
}
