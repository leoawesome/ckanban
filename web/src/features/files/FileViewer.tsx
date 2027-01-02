import { EmptyFile, isEmptyFile } from "./EmptyFile";
import { CsvTable, csvRegion, useCsv } from "./CsvTable";
import { useLookOnly } from "../../lib/lookOnly";
import { useContext, createContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { createPortal } from "react-dom";
import { api, copy, onReconnect, subscribe, type FileRootName, type Ticket, type TicketFile } from "../../lib/api";
import { formatSize } from "../../lib/attachText";
import { FileLinkContext, MessageBoxContext, type FileLinks, type MessageBox } from "../../lib/fileLinkContext";
import { fileSource, type FileSource } from "../../lib/fileSource";
import { HeaderMenu, type MenuItem } from "../../app/HeaderMenu";
import { CheckIcon, ChevronLeftIcon, CloseIcon, CopyIcon, PenIcon } from "../../components/icons";
import { toast } from "../../components/toast";
import { useDiscardAsk } from "../../hooks/useDiscardAsk";
import { fileApp, machine } from "../../lib/host";
import { useViewportFit } from "../../lib/sheet";
import { AskAbout } from "../chat/AskAbout";
import { copyWords, fileRows } from "../chat/linkRows";
import { useAlertShuts, useLayer } from "../../lib/layers";
import { useBackEntry } from "../../app/backEntry";
import { useFrameOver } from "../../app/ticketFrame";
import { forPopup, FRAME_CLOSE, OpenInTab } from "./Outputs";
import { PdfView } from "./PdfView";
import { ShareMenu } from "./ShareMenu";
import { baseName, HTML, IMAGE, MARKDOWN } from "../../lib/share";
import { Markdown } from "../chat/Transcript";
import { CommentBar, CommentSwitch, useFileComments } from "./MockComments";
import { usePhone } from "../../hooks/usePhone";
import { useWindowWidth } from "../../hooks/usePanels";
import { filePlace } from "../../app/panelState";
import { useOwnerName } from "../../hooks/botNames";
import { deskWho } from "../ticket/deskView";

const PDF = /\.pdf$/i;

const WHERE: Record<FileRootName, string> = {
  ticket: "this ticket's copy of the folder",
  project: "the project folder",
  outputs: "Outputs",
  mac: "",
};

/** An Outputs file's name for the Share menu; null for a file of the project, which has no Share. */
function outputName(ticket: Ticket | undefined, path: string, file: TicketFile | null): string | null {
  const dir = ticket?.outputDir;
  if (!dir) return null;
  if (path.startsWith(`${dir}/`)) return path.slice(dir.length + 1);
  // "outputs" is also the folder of a report from another ticket.
  return file?.root === "outputs" && file.dir.endsWith(`/${ticket.id}/outputs`) ? file.path : null;
}

/** Asks about text or a comment that isn't saved, then goes; `stays` when the user keeps the file open. */
export type Leave = (go: () => void, stays?: () => void) => void;

/** The open file, for whatever takes it away from outside. */
export interface OpenFile { leave: Leave; close: () => void }

/** The Chat page's file, beside the chat or, where there is no room for both, over it (chatpage/ChatPage.tsx). */
export interface FilePane {
  /** It covers the chat. */
  over: boolean;
  /** The teammate of the chat: its file is read again when its reply ends. */
  who: string;
  running: boolean;
  /** A file shows, or no longer. */
  onShown: (on: boolean) => void;
}

/** Who is told about text that isn't saved, for a file opened further in: a task's panel over its ticket. */
const DirtyContext = createContext<((dirty: boolean, drop?: () => void) => void) | undefined>(undefined);

/**
 * Gives the Markdown inside (chat, description, comments) chips for the files it mentions, and shows a tapped one, or
 * one opened under a reply: left of the ticket panel where there is room (filePlace), else full screen over it, or in the
 * Chat page's place beside the chat (`pane`).
 */
export function FileLinksProvider({ slug, ticketId, ticket, back, ticketWidth, view, panel, pane, onOpen, onDirty, fileRef, children }: {
  /** The board, and without a ticket the one whose folder a short path is looked up in. */
  slug: string;
  ticketId?: string;
  /** Whose files these are: gives an Outputs file its Share menu. */
  ticket?: Ticket;
  /** What closing the file goes back to ("Chat"), said on its button. Without it the button is a cross. */
  back?: string;
  /** The ticket panel's width on a computer, to stand beside it. Without it a file always lies over the panel. */
  ticketWidth?: number;
  /** What the panel shows (its tab): a file that lies over it closes when that changes. */
  view?: string;
  panel?: RefObject<HTMLElement>;
  pane?: FilePane;
  /** A file opens: what lies over the panel (the phone's details sheet), or stands in its place, goes. */
  onOpen?: () => void;
  /** The open file has text that isn't saved; `drop` forgets it. Without it, whoever is around this one is told. */
  onDirty?: (dirty: boolean, drop?: () => void) => void;
  /** Null while no file is open. */
  fileRef?: MutableRefObject<OpenFile | null>;
  children: React.ReactNode;
}) {
  const look = useLookOnly();
  const around = useContext(DirtyContext);
  const told = onDirty ?? around;
  const opens = useRef(onOpen);
  opens.current = onOpen;
  // `from`: the Chat page's next teammate has another board, and an open file stays the one it is.
  const [viewing, setViewing] = useState<{ path: string; of?: string; from: FileSource } | null>(null);
  const now = useRef(viewing);
  now.current = viewing;
  /** The open file's own way out: it asks about a half-written comment or text that isn't saved. */
  const leave = useRef<Leave | null>(null);
  /** Reads the open file again. Null on the page of someone it was shared with, which asks once. */
  const again = useRef<(() => void) | null>(null);
  const windowWidth = useWindowWidth();
  const phone = usePhone();
  const width = ticketWidth === undefined ? null : filePlace(windowWidth, ticketWidth);
  const beside = useRef(false);
  beside.current = !phone && (pane ? !pane.over : width !== null);
  const source = useMemo(() => fileSource({ board: slug, ticket: ticketId, look }), [slug, ticketId, look]);
  const links = useMemo<FileLinks>(() => ({
    find: source.find,
    open: (path, from) => {
      const of = from === ticketId ? undefined : from;
      // The file that is open already stays, with what is written there: only its text is read again.
      if (now.current?.path === path && now.current.of === of && now.current.from === source) {
        opens.current?.();
        return again.current?.();
      }
      const go = () => { opens.current?.(); setViewing({ path, of, from: source }); };
      if (leave.current) leave.current(go);
      else go();
    },
    ...(look ? {} : {
      about: source.about,
      onMac: (path: string, action: "open" | "reveal") => void onMac(source, path, action),
      downloadUrl: (path: string) => source.url(path, { owner: true, download: true }),
      beside: () => beside.current,
    }),
  }), [source, look]);
  const [messageBox, giveMessageBox] = useState<MessageBox | null>(null);
  const shut = () => {
    if (leave.current) leave.current(() => setViewing(null));
    else setViewing(null);
  };
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else if (!pane) setViewing(null);
  }, [slug, ticketId]);
  // Another tab, or one that needs a wider ticket (Changes): a file over it would hide what was just asked for.
  useEffect(() => { if (width === null && !pane) shut(); }, [view]);
  const shown = !!viewing;
  useLayoutEffect(() => { pane?.onShown(shown); }, [shown]);
  useLayoutEffect(() => {
    if (!fileRef) return;
    fileRef.current = shown ? { leave: (go, stays) => (leave.current ? leave.current(go, stays) : go()), close: () => setViewing(null) } : null;
    return () => { fileRef.current = null; };
  }, [shown, fileRef]);
  const viewer = viewing && (
    <FileViewer key={`${viewing.of ?? ""} ${viewing.path}`} source={viewing.from} of={viewing.of} ticket={viewing.of ? undefined : ticket} back={back} width={width} pane={pane} path={viewing.path}
      leaveRef={leave} againRef={again} messageBox={messageBox} onDirty={told} onClose={() => setViewing(null)} />
  );
  return (
    <DirtyContext.Provider value={told}><FileLinkContext.Provider value={links}><MessageBoxContext.Provider value={giveMessageBox}>
      {children}
      {viewer && (pane ? viewer : createPortal(viewer, panel?.current ?? document.body))}
    </MessageBoxContext.Provider></FileLinkContext.Provider></DirtyContext.Provider>
  );
}

/** Opens or shows a file on the Mac; what goes wrong is said in a message. */
async function onMac(source: FileSource, path: string, action: "open" | "reveal", of?: string) {
  try {
    await source.onMac(path, action, of);
  } catch (e) {
    toast(`Couldn't ${action === "open" ? "open it" : `show it in ${fileApp()}`}: ${(e as Error).message}`, { tone: "error" });
  }
}

/** A full folder as the user knows it. */
const homeShort = (dir: string) => dir.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");

/** A text field gives every line ending as one letter. */
const plain = (text: string) => text.replace(/\r\n?/g, "\n");

/** What stands on the disk under the text being edited, and what the user has made of it. */
interface Edit { path: string; from: string; version: string; text: string }
type Saving = "saving" | { error: string } | { newer: string } | null;

const sameFile = (a: TicketFile, b: TicketFile) =>
  a.content === b.content && a.size === b.size && a.tooLarge === b.tooLarge && a.root === b.root && a.dir === b.dir && a.path === b.path;

function FileViewer({ source, of, ticket, back, path, leaveRef, againRef, messageBox, width, pane, onDirty, onClose }: {
  source: FileSource;
  /** The task whose file this is. Comments on a page still go to the ticket whose chat it was opened from. */
  of?: string;
  ticket?: Ticket; back?: string; path: string; onClose: () => void;
  /** Gets this file's way out, for a link that opens another file in its place. */
  leaveRef: MutableRefObject<Leave | null>;
  /** Gets the way to read this file again, for a link that opens it a second time. */
  againRef: MutableRefObject<(() => void) | null>;
  /** Of the chat it was opened from, while that shows. */
  messageBox: MessageBox | null;
  onDirty?: (dirty: boolean, drop?: () => void) => void;
  /** Its width beside the ticket; null: over the ticket. */
  width: number | null;
  pane?: FilePane;
}) {
  const slug = source.board, ticketId = of ?? source.ticket;
  const phone = usePhone();
  const beside = pane ? !pane.over && !phone : width !== null;
  const look = useLookOnly();
  const [file, setFile] = useState<TicketFile | null>(null);
  /** Read by the owner's own routes: it can be edited, and has a menu. */
  const [owner, setOwner] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState(false);
  /** Why the newest try to read it again failed: the text it had stays under it. */
  const [againError, setAgainError] = useState<string | null>(null);
  /** Counts the pictures and PDFs asked for: a new number skips the browser's own copy. */
  const [version, setVersion] = useState(0);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const launchAttempt = useRef(0);
  const [copied, setCopied] = useState(false);

  // The line under the file, for the ticket's own files: whether its teammate works (they may be changing it), and
  // whether another text came in since, until the next run. On the Chat page: the teammate of the chat.
  const watched = (!!ticket || !!pane) && !look;
  const busy = pane ? pane.running : !!ticket?.running;
  const [working, setWorking] = useState(watched && busy);
  const [fresh, setFresh] = useState(false);
  const names = useOwnerName(), desk = ticket ? deskWho(ticket, "") : "";
  const worker = pane ? pane.who : names(desk) && !names.waiting?.(desk) ? `@${names(desk)}` : "The teammate";

  const shownFile = useRef<TicketFile | null>(null);
  const reads = useRef(0);
  /** Reads the file, the first time or again. Only the newest question's answer counts; the same text changes nothing. */
  const read = async (mine = false) => {
    const n = ++reads.current;
    const load = async () => {
      const { file: f, owner } = await source.read(path, of);
      const name = outputName(ticket, path, f);
      // A page or document over the size limit of a project file (pictures inside it) still shows, as in Outputs.
      const whole = f.tooLarge && name && ticketId && (HTML.test(name) || MARKDOWN.test(name)) ? await api.outputText(slug, ticketId, name) : null;
      return { owner, f: whole === null ? f : { ...f, tooLarge: false, content: whole } };
    };
    try {
      const { f, owner } = await load();
      if (n !== reads.current) return;
      setOwner(owner);
      const old = shownFile.current;
      setError(null);
      setAgainError(null);
      if (old && sameFile(old, f)) return;
      if (old) setFresh(!mine);
      shownFile.current = f;
      setFile(f);
      // A picture or PDF shows by its address, with no text to compare.
      if (old && old.size !== f.size) setVersion((v) => v + 1);
    } catch (e) {
      if (n !== reads.current) return;
      if (shownFile.current) return setAgainError((e as Error).message);
      setGone((e as { status?: number }).status === 404);
      setError((e as Error).message);
    }
  };
  const readNow = useRef(read);
  readNow.current = read;
  useEffect(() => {
    void readNow.current();
    return () => { reads.current++; };
  }, [source, ticketId, path]);

  // The AI may have changed it: read again when its ticket's reply ends (once, not at every step) and after a lost
  // connection, which may have hidden that end. Not for someone it was shared with.
  const running = useRef(ticket || pane ? busy : undefined);
  const runs = async (on: boolean) => {
    if (running.current === on) return;
    running.current = on;
    if (on) {
      setWorking(true);
      setFresh(false);
      return;
    }
    // "Working" stays until the file is read, or the usual line would flash by before "New version".
    await readNow.current();
    if (!running.current) setWorking(false);
  };
  // The page can hear of it without that news, e.g. after a lost connection.
  useEffect(() => { if (watched) void runs(busy); }, [busy]);
  useEffect(() => {
    if (look) return;
    againRef.current = () => {
      setVersion((v) => v + 1);
      void readNow.current();
    };
    const off = !ticketId ? () => {} : subscribe((e) => {
      if (e.type !== "ticket.updated" || e.profile !== slug || e.ticket.id !== ticketId) return;
      void runs(!!e.ticket.running);
    });
    const offRe = onReconnect(() => void readNow.current());
    return () => { againRef.current = null; off(); offRe(); };
  }, [slug, ticketId, look]);

  const name = baseName(path);
  const text = file?.content ?? null;
  const empty = useMemo(() => isEmptyFile(file?.size, text), [file?.size, text]);
  const csv = useCsv(name, empty || file?.binary ? null : text);
  const kind = empty ? "empty" : IMAGE.test(name) ? "image" : PDF.test(name) ? "pdf" : HTML.test(name) ? "html" : MARKDOWN.test(name) ? "md" : "text";
  const shared = file ? outputName(ticket, path, file) : null;

  // ---- editing ----
  const [edit, setEdit] = useState<Edit | null>(null);
  const [opening, setOpening] = useState(false);
  const [saving, setSaving] = useState<Saving>(null);
  const dirty = !!edit && edit.text !== edit.from;
  const area = useRef<HTMLTextAreaElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const stopEdit = () => { setEdit(null); setSaving(null); };
  // The full address from here on: a short one could stand for another file once a run has made a copy.
  const real = file && owner ? `${file.dir.replace(/\/$/, "")}/${file.path}` : path;
  const startEdit = async () => {
    setOpening(true);
    try {
      // The text as it stands on the disk: what shows here has saved keys masked.
      const t = await api.macFileText(real);
      if (alive.current) setEdit({ path: real, from: plain(t.text), text: plain(t.text), version: t.version });
    } catch (e) {
      toast(`Couldn't open it for editing: ${(e as Error).message}`, { tone: "error" });
    } finally {
      if (alive.current) setOpening(false);
    }
  };
  const save = async (over?: string) => {
    if (!edit || saving === "saving" || (!dirty && !over)) return;
    setSaving("saving");
    try {
      await api.saveMacFile(edit.path, edit.text, over ?? edit.version);
      toast(`Saved ${name}`);
      if (!alive.current) return;
      stopEdit();
      // Its own save is no news from the teammate.
      await readNow.current(true);
    } catch (e) {
      const { status, body, message } = e as Error & { status?: number; body?: { changed?: boolean; version?: string } };
      if (!alive.current) toast(`Couldn't save ${name}: ${message}`, { tone: "error" });
      else setSaving(status === 409 && body?.changed && body.version ? { newer: body.version } : { error: message });
    }
  };
  const takeNewer = () => { stopEdit(); void readNow.current(true); };
  useEffect(() => {
    if (!edit) return;
    area.current?.focus({ preventScroll: true });
    area.current?.setSelectionRange(0, 0);
    return () => { requestAnimationFrame(() => { if (document.activeElement === document.body) editButton.current?.focus({ preventScroll: true }); }); };
  }, [!!edit]);
  const newer = !!saving && typeof saving === "object" && "newer" in saving;
  // Not on one of its buttons: the next key someone types would answer for them.
  useEffect(() => { if (newer && document.activeElement !== area.current) asked.current?.focus(); }, [newer]);
  const asked = useRef<HTMLDivElement>(null);
  const dirtyTold = useRef(onDirty);
  dirtyTold.current = onDirty;
  useEffect(() => {
    if (!dirty) return;
    dirtyTold.current?.(true, stopEdit);
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => { dirtyTold.current?.(false); window.removeEventListener("beforeunload", warn); };
  }, [dirty]);
  const discard = useDiscardAsk(dirty);
  const leave: Leave = (go, stays) => discard.leave(() => { stopEdit(); comments.leave(go); }, stays);

  const close = () => leave(onClose);
  useFrameOver("file");
  // Beside the ticket it is a companion, not a window on top: Esc closes it first, every other key stays the ticket's.
  useLayer(close, { skipInInputs: true, escapeOnly: beside });
  // Esc while editing is Cancel.
  useLayer(() => discard.leave(stopEdit), { active: !!edit, escapeOnly: beside });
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
  useBackEntry(phone || !!pane || dirty, close, { keep: !!pane });
  // Without the question: the alert's page would open under it.
  useAlertShuts(onClose, phone && !dirty);
  useViewportFit(box, !!edit);

  // One path for a file of Outputs however it was opened, so its comments are the same ones there.
  const commentFile = kind !== "html" || !file || look || !source.ticket ? null : shared && ticket?.outputDir ? `${ticket.outputDir}/${shared}` : `${file.dir}/${file.path}`;
  const page = useMemo(() => (kind === "html" && text !== null ? forPopup(text) : undefined), [kind, text]);
  const comments = useFileComments({ slug, chatId: source.ticket ?? "", file: commentFile, html: page });

  useLayoutEffect(() => {
    leaveRef.current = leave;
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

  const raw = `${source.url(path, { of, owner })}${version ? `&v=${version}` : ""}`;
  const download = source.url(path, { of, owner, download: true });
  const says = edit || !watched ? null : working && !beside ? `${worker} is working on it` : fresh ? "New version, just now" : null;
  const folder = file ? file.path.split("/").slice(0, -1).join("/") : "";

  function openOnComputer(projectPath: string) {
    const attempt = ++launchAttempt.current;
    setLaunchError(null);
    void api.openFile(slug, projectPath).catch((e) => {
      if (attempt === launchAttempt.current) setLaunchError(e.message);
    });
  }

  const copyText = () => void copy(text!).then((ok) => { setCopied(ok); setTimeout(() => setCopied(false), 1500); });
  // Copy is in Share on a phone and for a page beside the ticket (Comment needs the room); a PDF's text is raw data.
  const mayCopy = text !== null && kind !== "pdf" && !((phone || (beside && kind === "html")) && shared);
  const rows = owner && file ? fileRows({ about: { kind: "file", runs: !!file.runs }, onMac: (action) => void onMac(source, real, action), url: download }) : [];
  const menu: MenuItem[] = !owner || !file ? [] : [
    ...(mayCopy && phone ? [{ label: "Copy the text", icon: <CopyIcon size={16} />, onSelect: copyText }] : []),
    { label: "Copy path", icon: <CopyIcon size={16} />, onSelect: () => void copyWords(real) },
    ...rows.map((r) => ({ label: r.label, icon: r.icon, onSelect: r.run })),
  ];
  const editable = owner && !!file?.editable && !PDF.test(name) && !IMAGE.test(name);

  const noPreview = file && (owner ? (
    <div className="file-none">
      <b>{file.tooLarge ? `This file is too big to show here (${formatSize(file.size)}).` : "This file can't be shown here."}</b>
      <div className="file-none-acts">{rows.map((r) => <button key={r.label} type="button" className="btn icon-label" onClick={r.run}>{r.icon} {r.label}</button>)}</div>
    </div>
  ) : (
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
  ));
  const failed = gone && !look ? (
    <div className="file-none" role="alert">
      <b>This file isn't there any more.</b>
      <span className="muted">It was moved, renamed or deleted. Your teammate can say where it is now.</span>
      <div className="file-none-acts">
        <button type="button" className="btn" onClick={() => void readNow.current()}>Look again</button>
        <button type="button" className="btn icon-label" onClick={() => void copyWords(path)}><CopyIcon size={14} /> Copy path</button>
      </div>
    </div>
  ) : <div className="banner error inline" role="alert">Couldn't open this file: {error}</div>;
  const whereLine = file && (file.root === "mac" ? `${homeShort(file.dir)} · on your ${machine()}` : `${folder ? `${folder} · ` : ""}in ${WHERE[file.root]}`);

  // Words picked here go to the chat's message box, which has to be seen: a file over the chat closes.
  const covers = phone || !beside;
  const canQuote = !edit && !look && text !== null && (kind === "md" || kind === "text");

  return (
    <div ref={box} className={`output-view reader file-viewer${kind === "html" || kind === "pdf" ? ` ${kind}` : ""}${pane ? " in-pane chatp-web" : beside ? " beside" : ""}${edit ? " editing" : ""}`}
      style={beside && !pane ? { width: width! } : undefined} role={beside ? "region" : "dialog"} aria-label={name}>
      <div className="output-bar">
        <button className="output-back" onClick={close} aria-label={back && !beside ? `Back to the ${back.toLowerCase()}` : "Close"} title={beside ? "Close (Esc)" : undefined}>
          {back && !beside ? <><ChevronLeftIcon size={14} /> {back}</> : <CloseIcon size={14} />}
        </button>
        <span className="output-bar-name" title={real}>{name}{owner && file && <small>{whereLine}</small>}</span>
        {edit ? <>
          <button type="button" className="btn" onClick={() => discard.leave(stopEdit)} disabled={saving === "saving"}>Cancel</button>
          <button type="button" className="btn primary" onClick={() => void save()} disabled={!dirty || newer} aria-disabled={saving === "saving" || undefined}>{saving === "saving" ? "Saving…" : "Save"}</button>
        </> : <>
          {kind === "html" && text !== null && !look && source.ticket && <CommentSwitch c={comments} />}
          {kind === "html" && text !== null && <OpenInTab name={name} html={text} />}
          {editable && <button ref={editButton} type="button" className="btn small icon-label" disabled={opening} onClick={() => comments.leave(() => void startEdit())}><PenIcon size={12} /> Edit</button>}
          {mayCopy && !(phone && owner) && (
            <button className="btn small" onClick={copyText}>
              {copied ? <><CheckIcon size={12} /> Copied</> : <><CopyIcon size={12} /> Copy</>}
            </button>
          )}
          {ticket && shared && !look && <ShareMenu slug={slug} ticket={ticket} name={shared} variant="button" plain={comments.on} text={text} />}
          {menu.length > 0 && <HeaderMenu label={`More for ${name}`} items={menu} theme={false} />}
        </>}
      </div>
      {saving && saving !== "saving" && ("newer" in saving ? (
        <div ref={asked} tabIndex={-1} className="banner warn inline file-newer" role="alert">
          <span>This file was changed while you edited it. Nothing is overwritten yet.</span>
          <span className="file-newer-acts">
            <button type="button" className="btn" onClick={() => void save(saving.newer)}>Save my text over it</button>
            <button type="button" className="btn" onClick={takeNewer}>Drop mine, show the newer one</button>
          </span>
        </div>
      ) : <div className="banner error inline file-viewer-again" role="alert">Couldn't save: {saving.error}. Your text is still here.</div>)}
      {againError && <div className="banner error inline file-viewer-again" role="alert">Couldn't read the file again: {againError}</div>}
      {edit ? <div className="output-body file-edit"><textarea ref={area} className="input" aria-label={`Text of ${name}`} value={edit.text} spellCheck={false} autoCapitalize="off" autoCorrect="off" readOnly={saving === "saving"}
        onChange={(e) => { const { value } = e.target; setEdit((x) => x && { ...x, text: value }); }}
        onKeyDown={(e) => { if (e.key.toLowerCase() === "s" && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) { e.preventDefault(); if (!newer) void save(); } }} /></div>
      : <div ref={body} className="output-body" tabIndex={kind === "html" || kind === "pdf" ? -1 : 0} {...(csv && csvRegion(name))}>
        {error ? failed
          : !file ? <div className="muted">Loading…</div>
          : empty ? <EmptyFile />
          : kind === "image" ? <div className="output-image"><img src={raw} alt={name} /></div>
          : kind === "pdf" ? <PdfView key={version} url={raw} name={name} downloadUrl={download} />
          : text === null ? noPreview
          : kind === "html" ? <iframe className="output-html" sandbox="allow-scripts" ref={frame} srcDoc={comments.doc} title={`Preview of ${name}`} />
          : kind === "md" ? <Markdown text={text} wholeLinks />
          : csv === undefined ? <div className="muted">Loading…</div>
          : csv ? <CsvTable csv={csv} name={name} download={download} />
          : <pre>{text}</pre>}
      </div>}
      {canQuote && messageBox && <div className="chat-jump"><AskAbout log={body} box={messageBox.box} setDraft={messageBox.setDraft} from={name} onAdded={covers ? onClose : undefined} /></div>}
      {kind === "html" && !look && source.ticket && !edit && <CommentBar c={comments} />}
      {comments.editor}
      {discard.dialog && createPortal(discard.dialog, document.body)}
      {file && (
        <div className="file-viewer-where muted small" title={`${file.dir}/${file.path}`}>
          {/* Always there, so a screen reader hears it change; the usual line isn't read out again. */}
          <span role="status">{says}</span>
          {edit ? "If a teammate changes this file while you edit, you are asked before anything is overwritten"
            : !says && (!owner ? `${whereLine} · read only` : file.locked ? `Locked on your ${machine()}, so it can't be edited here` : watched ? "Read again when a run ends" : whereLine)}
        </div>
      )}
    </div>
  );
}
