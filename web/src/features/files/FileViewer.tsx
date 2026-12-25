import { useLookOnly } from "../../lib/lookOnly";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { createPortal } from "react-dom";
import { api, copy, type FileRootName, type Ticket, type TicketFile } from "../../lib/api";
import { formatSize } from "../../lib/attachText";
import { fileFinder, FileLinkContext, type FileLinks } from "../../lib/fileLinkContext";
import { CheckIcon, ChevronLeftIcon, CloseIcon, CopyIcon } from "../../components/icons";
import { useAlertShuts, useLayer } from "../../lib/layers";
import { useBackEntry } from "../../app/backEntry";
import { forPopup, FRAME_CLOSE, OpenInTab } from "./Outputs";
import { PdfView } from "./PdfView";
import { ShareMenu } from "./ShareMenu";
import { baseName, HTML, IMAGE, MARKDOWN } from "../../lib/share";
import { Markdown } from "../chat/Transcript";
import { CommentBar, CommentSwitch, useFileComments } from "./MockComments";
import { usePhone } from "../../hooks/usePhone";
import { useWindowWidth } from "../../hooks/usePanels";
import { filePlace } from "../../app/panelState";

const PDF = /\.pdf$/i;

const WHERE: Record<FileRootName, string> = {
  ticket: "this ticket's copy of the folder",
  project: "the project folder",
  outputs: "Outputs",
};

/** An Outputs file's name for the Share menu; null for a file of the project, which has no Share. */
function outputName(ticket: Ticket | undefined, path: string, file: TicketFile | null): string | null {
  const dir = ticket?.outputDir;
  if (!dir) return null;
  if (path.startsWith(`${dir}/`)) return path.slice(dir.length + 1);
  // "outputs" is also the folder of a report from another ticket.
  return file?.root === "outputs" && file.dir.endsWith(`/${ticket.id}/outputs`) ? file.path : null;
}

/**
 * Gives the ticket's Markdown (chat, description, comments) chips for the files it mentions, and shows a tapped one, or
 * one opened under a reply: left of the ticket panel where there is room (filePlace), else full screen over it. Read only.
 */
export function FileLinksProvider({ slug, ticketId, ticket, back, ticketWidth, view, panel, children }: {
  slug: string;
  ticketId: string;
  /** Whose files these are: gives an Outputs file its Share menu. */
  ticket?: Ticket;
  /** What closing the file goes back to ("Chat"), said on its button. Without it the button is a cross. */
  back?: string;
  /** The ticket panel's width on a computer, to stand beside it. Without it a file always lies over the panel. */
  ticketWidth?: number;
  /** What the panel shows (its tab): a file that lies over it closes when that changes. */
  view?: string;
  panel: RefObject<HTMLElement>;
  children: React.ReactNode;
}) {
  const [viewing, setViewing] = useState<{ path: string; of?: string } | null>(null);
  const now = useRef(viewing);
  now.current = viewing;
  /** The open file's own way out: it asks about a half-written comment. */
  const leave = useRef<Leave | null>(null);
  const links = useMemo<FileLinks>(() => ({
    find: fileFinder(async (paths) => Object.keys((await api.findFiles(slug, ticketId, paths)).found)),
    open: (path, from) => {
      const of = from === ticketId ? undefined : from;
      // The file that is open already stays, with what is written there.
      if (now.current?.path === path && now.current.of === of) return;
      const go = () => setViewing({ path, of });
      if (leave.current) leave.current(go);
      else go();
    },
  }), [slug, ticketId]);
  const windowWidth = useWindowWidth();
  const width = ticketWidth === undefined ? null : filePlace(windowWidth, ticketWidth);
  useEffect(() => setViewing(null), [slug, ticketId]);
  // Another tab, or one that needs a wider ticket (Changes): a file over it would hide what was just asked for.
  useEffect(() => { if (width === null) setViewing(null); }, [view]);
  return (
    <FileLinkContext.Provider value={links}>
      {children}
      {viewing && createPortal(
        <FileViewer key={`${viewing.of ?? ""} ${viewing.path}`} slug={slug} ticketId={viewing.of ?? ticketId} chatId={ticketId} ticket={viewing.of ? undefined : ticket} back={back} width={width} path={viewing.path} leaveRef={leave} onClose={() => setViewing(null)} />,
        panel.current ?? document.body,
      )}
    </FileLinkContext.Provider>
  );
}

type Leave = (go: () => void) => void;

function FileViewer({ slug, ticketId, chatId, ticket, back, width, path, leaveRef, onClose }: {
  slug: string; ticketId: string;
  /** The ticket whose chat this was opened from: comments on a page go there, also for a file of one of its tasks. */
  chatId: string;
  ticket?: Ticket; back?: string; path: string; onClose: () => void;
  /** Gets this file's way out, for a link that opens another file in its place. */
  leaveRef: MutableRefObject<Leave | null>;
  /** Its width beside the ticket; null: over the ticket. */
  width: number | null;
}) {
  const beside = width !== null;
  const look = useLookOnly();
  const [file, setFile] = useState<TicketFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const launchAttempt = useRef(0);
  const [copied, setCopied] = useState(false);
  const phone = usePhone();

  useEffect(() => {
    let live = true;
    const load = async () => {
      const f = await api.ticketFile(slug, ticketId, path);
      const name = outputName(ticket, path, f);
      // A page or document over the size limit of a project file (pictures inside it) still shows, as in Outputs.
      const whole = f.tooLarge && name && (HTML.test(name) || MARKDOWN.test(name)) ? await api.outputText(slug, ticketId, name) : null;
      if (live) setFile(whole === null ? f : { ...f, tooLarge: false, content: whole });
    };
    load().catch((e) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [slug, ticketId, path]);

  const close = () => comments.leave(onClose);
  // Beside the ticket it is a companion, not a window on top: Esc closes it first, every other key stays the ticket's.
  useLayer(close, { skipInInputs: true, escapeOnly: beside });
  // Beside the ticket the keyboard goes along (arrows scroll the file); closing gives it back.
  const box = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    const opener = document.activeElement as HTMLElement | null;
    const panel = el?.closest<HTMLElement>(".panel");
    if (beside) body.current?.focus({ preventScroll: true });
    return () => {
      if (el?.contains(document.activeElement)) (opener?.isConnected && !el.contains(opener) ? opener : panel)?.focus({ preventScroll: true });
    };
  }, []);
  // On a phone the Back gesture closes the file, not the ticket.
  useBackEntry(phone, close);
  // Without the question: the alert's page would open under it.
  useAlertShuts(onClose, phone);

  const name = baseName(path);
  const kind = IMAGE.test(name) ? "image" : PDF.test(name) ? "pdf" : HTML.test(name) ? "html" : MARKDOWN.test(name) ? "md" : "text";
  const text = file?.content ?? null;
  const shared = file ? outputName(ticket, path, file) : null;
  // One path for a file of Outputs however it was opened, so its comments are the same ones there.
  const commentFile = kind !== "html" || !file || look ? null : shared && ticket?.outputDir ? `${ticket.outputDir}/${shared}` : `${file.dir}/${file.path}`;
  const page = useMemo(() => (kind === "html" && text !== null ? forPopup(text) : undefined), [kind, text]);
  const comments = useFileComments({ slug, chatId, file: commentFile, html: page });

  useLayoutEffect(() => {
    leaveRef.current = comments.leave;
    return () => { leaveRef.current = null; };
  });

  // Esc pressed inside a page. The page in the frame is untrusted: only this frame, and only this one word, counts.
  const { frame } = comments;
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (frame.current && e.source === frame.current.contentWindow && e.data === FRAME_CLOSE) closeRef.current();
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const raw = api.ticketFileUrl(slug, ticketId, path);
  const download = api.ticketFileUrl(slug, ticketId, path, true);
  const folder = file ? file.path.split("/").slice(0, -1).join("/") : "";

  function openOnComputer(projectPath: string) {
    const attempt = ++launchAttempt.current;
    setLaunchError(null);
    void api.openFile(slug, projectPath).catch((e) => {
      if (attempt === launchAttempt.current) setLaunchError(e.message);
    });
  }

  const noPreview = file && (
    <div className="output-binary muted">
      {file.tooLarge ? `This file is too big to show here (${formatSize(file.size)}).` : "This file can't be shown here."}{" "}
      <a href={download} download={name}>Download it</a>
      {!phone && !look && file.root === "project" && (
        <> or <button className="link-btn" onClick={() => openOnComputer(file.path)}>open it on this computer</button></>
      )}
      .
      {!phone && launchError && (
        <div className="banner error inline" role="alert">Couldn't open this file on this computer: {launchError}</div>
      )}
    </div>
  );

  return (
    <div ref={box} className={`output-view reader file-viewer${kind === "html" || kind === "pdf" ? ` ${kind}` : ""}${beside ? " beside" : ""}`}
      style={beside ? { width } : undefined} role={beside ? "region" : "dialog"} aria-label={name}>
      <div className="output-bar">
        <button className="output-back" onClick={close} aria-label={back && !beside ? `Back to the ${back.toLowerCase()}` : "Close"} title={beside ? "Close (Esc)" : undefined}>
          {back && !beside ? <><ChevronLeftIcon size={14} /> {back}</> : <CloseIcon size={14} />}
        </button>
        <span className="output-bar-name" title={path}>{name}</span>
        {kind === "html" && text !== null && !look && <CommentSwitch c={comments} />}
        {kind === "html" && text !== null && <OpenInTab name={name} html={text} />}
        {/* On a phone, and for a page beside the ticket (Comment needs the room), Copy is in Share; a file without Share
            keeps it. A PDF's text is raw data, no use pasted. */}
        {text !== null && kind !== "pdf" && !((phone || (beside && kind === "html")) && shared) && (
          <button className="btn small" onClick={() => void copy(text).then((ok) => { setCopied(ok); setTimeout(() => setCopied(false), 1500); })}>
            {copied ? <><CheckIcon size={12} /> Copied</> : <><CopyIcon size={12} /> Copy</>}
          </button>
        )}
        {ticket && shared && !look && <ShareMenu slug={slug} ticket={ticket} name={shared} variant="button" plain={comments.on} text={text} />}
      </div>
      <div ref={body} className="output-body" tabIndex={kind === "html" || kind === "pdf" ? -1 : 0}>
        {error ? <div className="banner error inline" role="alert">Couldn't open this file: {error}</div>
          : !file ? <div className="muted">Loading…</div>
          : kind === "image" ? <div className="output-image"><img src={raw} alt={name} /></div>
          : kind === "pdf" ? <PdfView url={raw} name={name} downloadUrl={download} />
          : text === null ? noPreview
          : kind === "html" ? <iframe className="output-html" sandbox="allow-scripts" ref={frame} srcDoc={comments.doc} title={`Preview of ${name}`} />
          : kind === "md" ? <Markdown text={text} wholeLinks />
          : <pre>{text}</pre>}
      </div>
      {kind === "html" && !look && <CommentBar c={comments} />}
      {comments.editor}
      {file && (
        <div className="file-viewer-where muted small" title={`${file.dir}/${file.path}`}>
          {folder ? `${folder} · ` : ""}in {WHERE[file.root]} · read only
        </div>
      )}
    </div>
  );
}
