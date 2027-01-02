import { EmptyFile, isEmptyFile } from "./EmptyFile";
import { CsvTable, csvRegion, useCsv } from "./CsvTable";
import { useLookOnly } from "../../lib/lookOnly";
import { useDeskName } from "../ticket/DeskName";
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, copy, isArtifactLink, safeHref, subscribe, type OutputFile, type Ticket, type TicketLink } from "../../lib/api";
import { CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, CopyIcon, DownloadIcon, ExternalIcon, LinkIcon } from "../../components/icons";
import { fullTime, timeAgo } from "../../lib/time";
import { LoadState } from "../../components/formParts";
import { useLoadAgain } from "../../hooks/useLoadAgain";
import { useNow } from "../../hooks/useNow";
import { baseName, BINARY, dragFile, HTML, IMAGE, MARKDOWN } from "../../lib/share";
import { ShareMenu } from "./ShareMenu";
import { useLayer } from "../../lib/layers";
import { useBackEntry } from "../../app/backEntry";
import { besideChat, useFrameOver } from "../../app/ticketFrame";
import { usePhone } from "../../hooks/usePhone";
import { PdfView } from "./PdfView";
import { browserStore } from "../../lib/drafts";
import { type FormPreview, isPicked, loadProgress, pickFromPreview, previewOptions, flipTo } from "../ticket/formPreview";
import { DesignPickBar } from "../ticket/DesignPickBar";
import { findOutput } from "./outputFind";
import { isAutoPicture, isPicture, resultFiles } from "./fileCards";
import { fileIcon } from "./fileIcon";
import { Markdown } from "../chat/Transcript";
import { CommentBar, CommentSwitch, useFileComments } from "./MockComments";
import { useComments } from "./commentStore";
import { mockKey, unsentLabel } from "./mockParts";
import { WebPages } from "../webview/WebPages";

function kb(n: number): string {
  return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;
}

/** Show the filter once the list gets long. */
const FILTER_MIN = 10;

/** Folder paths containing a file: "a/b/c.png" -> ["a", "a/b"]. */
const ancestors = (path: string) => path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));

interface Folder { path: string; name: string; folders: Folder[]; files: OutputFile[]; count: number }

function buildTree(files: OutputFile[]): Folder {
  const root: Folder = { path: "", name: "", folders: [], files: [], count: 0 };
  const byPath = new Map([["", root]]);
  for (const f of files) {
    let dir = root;
    for (const p of ancestors(f.name)) {
      let next = byPath.get(p);
      if (!next) {
        next = { path: p, name: baseName(p), folders: [], files: [], count: 0 };
        byPath.set(p, next);
        dir.folders.push(next);
      }
      dir = next;
    }
    dir.files.push(f);
  }
  const sort = (d: Folder): number => {
    d.folders.sort((a, b) => a.name.localeCompare(b.name));
    d.files.sort((a, b) => baseName(a.name).localeCompare(baseName(b.name)));
    d.count = d.files.length + d.folders.reduce((n, s) => n + sort(s), 0);
    return d.count;
  };
  sort(root);
  return root;
}

/** Files in the order the tree shows them: each folder's subfolders first, then its files. */
function flatten(d: Folder): string[] {
  return [...d.folders.flatMap(flatten), ...d.files.map((f) => f.name)];
}

/** Reports first: a report/summary/result/readme markdown file, shallowest then newest. */
const REPORT = /^(report|summary|result|readme|findings)\b.*\.(md|markdown)$/i;
const depthOf = (name: string) => name.split("/").length - 1;
/** How many results the "Reports and recent" group holds at most. */
const FEATURED_MAX = 6;

/** A long list with folders: it starts with its folders shut, and with the results in a group on top. */
const isLong = (files: OutputFile[]) => files.length > FILTER_MIN && files.some((f) => f.name.includes("/"));

/** The results in the order to look at them: reports, then the newest others, pictures last. Working files are left out. */
function resultsInOrder(files: OutputFile[]): OutputFile[] {
  const rank = (f: OutputFile) => (REPORT.test(baseName(f.name)) ? 0 : isPicture(f.name) ? 2 : 1);
  return resultFiles(files).sort((a, b) => rank(a) - rank(b)
    || (rank(a) === 0 ? depthOf(a.name) - depthOf(b.name) : 0)
    || b.updatedAt.localeCompare(a.updatedAt));
}

/** The closed group for pictures the board's browser took: a key no folder can have (paths never start with "/"). */
const AUTO_GROUP = "/auto";
const notAuto = (f: OutputFile) => !isAutoPicture(f.name);

/** Keep in step with the `@container (max-width: 640px)` rules for .outputs in styles.css. */
const NARROW = 640;

const PDF = /\.pdf$/i;

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Appended to previewed HTML. Pages made for a desktop (a fixed-width card centred with flexbox, say) overflow a phone
 * on both sides, and the part off the left edge can't be scrolled to. Lay the page out wide enough for everything to
 * fit, then zoom it out to the frame's width (not below 60%, past that it scrolls, from the left edge).
 * It measures again after a click, since a click can change the layout. What a row inside the page cuts off (a slider's
 * cards, slid or scrolled out of sight) is not page width. A page that cuts off its own sides is measured as if nothing
 * in it had been moved by a transform, so a slider there gives the same size after every step.
 */
const FIT_SCRIPT = `<script>(function(){var d=document.documentElement,on=0;
function shift(s,e){var m=s.transform.match(/^matrix(3d)?\\((.+)\\)$/),x=m?+m[2].split(",")[m[1]?12:4]:0,t=parseFloat(s.translate)||0;
return x+(/^\\S+%/.test(s.translate)?t*(e.offsetWidth||0)/100:t)}
function fit(){if(on){d.style.zoom="";d.style.minWidth="";on=0}var vw=d.clientWidth,w=vw;window.scrollTo(0,window.scrollY);if(!document.body)return;
var cut=/hidden|clip/.test(getComputedStyle(d).overflowX+getComputedStyle(document.body).overflowX);
for(var i=0;i<3;i++){var l=0,right=0,e=document.body.getElementsByTagName("*"),n=Math.min(e.length,5000),seen=new Map();
for(var j=0;j<n;j++){var s=getComputedStyle(e[j]),up=seen.get(e[j].parentNode)||{x:0,out:false},x=up.x+(cut?shift(s,e[j]):0);
seen.set(e[j],{x:x,out:up.out||s.overflowX!=="visible"});if(up.out)continue;
var r=e[j].getBoundingClientRect();if(r.width){l=Math.min(l,r.left-x);right=Math.max(right,r.right-x)}}
var need=Math.ceil(Math.max(cut?right:d.scrollWidth,w-2*l));if(need<=w+1)break;w=need;d.style.minWidth=w+"px";on=1}
if(on)d.style.zoom=String(Math.max(vw/w,0.6))}
var t;function later(){clearTimeout(t);t=setTimeout(fit,60)}
addEventListener("load",fit);addEventListener("resize",later);addEventListener("click",later,true);fit()})()</script>`;

export const withFit = (html: string) => html + FIT_SCRIPT;

/** What a previewed page sends its window when Escape is pressed inside it (the only message the window accepts). */
export const FRAME_CLOSE = "ck-preview-close";

/**
 * Added to a page shown in the mockup pop-up. Escape pressed inside a sealed frame doesn't reach the board by itself.
 * And a "#" link in a srcdoc page points at the board's own address: it would load the board in the frame and add a
 * step to the browser's history, so it scrolls to its place here instead.
 */
const POPUP_SCRIPT = `<script>addEventListener("keydown",function(e){if(e.key==="Escape"&&!e.isComposing)parent.postMessage("${FRAME_CLOSE}","*")},true);
addEventListener("click",function(e){var a=e.target.closest&&e.target.closest('a[href^="#"]');if(!a||e.defaultPrevented)return;e.preventDefault();
var id=a.getAttribute("href").slice(1),to=id&&document.getElementById(id);if(to)to.scrollIntoView();else if(!id)scrollTo(0,0)})</script>`;

export const forPopup = (html: string) => withFit(html) + POPUP_SCRIPT;

/**
 * Claude-written HTML only ever runs in an opaque-origin frame (sandbox without allow-same-origin), so it can't
 * reach the board's API. A new tab gets a script-free page on a blob URL that wraps the same sandboxed frame.
 */
export function openInTab(name: string, html: string) {
  const page = `<!doctype html><meta charset="utf-8"><title>${escapeAttr(name)}</title>`
    + `<style>html,body{margin:0;height:100%}iframe{display:block;border:0;width:100%;height:100%}</style>`
    + `<iframe sandbox="allow-scripts" srcdoc="${escapeAttr(withFit(html))}"></iframe>`;
  const url = URL.createObjectURL(new Blob([page], { type: "text/html" }));
  window.open(url, "_blank", "noopener");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Open in new tab in a reader's top bar: words on a computer, on a phone the icon, so Comment and Share stay on its line. */
export function OpenInTab({ name, html }: { name: string; html: string | null }) {
  const phone = usePhone();
  return (
    <button type="button" className={phone ? "icon-btn" : "link-btn small"} aria-label="Open in new tab" title={phone ? "Open in new tab" : undefined} disabled={html === null}
      onClick={() => html !== null && openInTab(name, html)}>
      {phone ? <ExternalIcon /> : "Open in new tab"}
    </button>
  );
}

/** A file's name in its row, and under it how many comments on it wait to be sent (`comments`: where they are kept). */
function RowName({ comments, children }: { comments: string | null; children: React.ReactNode }) {
  const unsent = useComments(comments).length;
  const name = <span className="output-name">{children}</span>;
  return unsent ? <span className="output-two">{name}<span className="muted small">{unsentLabel(unsent)}</span></span> : name;
}

/** Where a link came from, as the row's tag; the ticket's own publishes need none. */
function sourceTag(l: TicketLink): string | null {
  if (l.source.startsWith("huddle:")) return "huddle";
  if (l.source === "share") return "share link";
  if (l.source === "result") return "result";
  return null;
}

function linkMeta(l: TicketLink): string {
  if (l.source === "share") return "share link";
  if (l.source.startsWith("huddle:")) return `claude.ai artifact · by ${l.source.slice("huddle:".length)} in huddle`;
  if (l.source === "result") return "claude.ai artifact · from the result summary";
  return "claude.ai artifact";
}

/** The ticket's artifacts and share links (newest first), the newest artifact highlighted. Hidden when there are none. */
function Links({ links }: { links: TicketLink[] }) {
  const [copied, setCopied] = useState(false);
  const shown = links.filter((l) => safeHref(l.url));
  if (!shown.length) return null;
  const top = shown.find(isArtifactLink);
  const rest = shown.filter((l) => l !== top);
  return (
    <section className="output-links" aria-label="Links">
      {top && (
        <div className="link-row latest">
          <span className="link-icon" aria-hidden>★</span>
          <span className="link-text">
            <span className="link-label" title={top.url}>{top.label}</span>
            <span className="muted small" title={fullTime(top.at)}>{linkMeta(top)} · latest · updated {timeAgo(top.at)}</span>
          </span>
          {sourceTag(top) && <span className="link-src">{sourceTag(top)}</span>}
          <a className="btn primary small" href={safeHref(top.url)} target="_blank" rel="noreferrer">Open <ExternalIcon size={12} /></a>
          <button className="btn small" onClick={() => copy(top.url).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>
            {copied ? <><CheckIcon size={12} /> Copied</> : <><CopyIcon size={12} /> Copy link</>}
          </button>
        </div>
      )}
      {rest.map((l) => (
        <div key={l.url} className="link-row">
          <span className="link-icon" aria-hidden>{isArtifactLink(l) ? "◆" : <LinkIcon size={14} />}</span>
          <span className="link-text">
            <span className="link-label" title={l.url}>{l.label}</span>
            <span className="muted small" title={fullTime(l.at)}>{linkMeta(l)} · {timeAgo(l.at)}</span>
          </span>
          {sourceTag(l) && <span className="link-src">{sourceTag(l)}</span>}
          <a className="btn small" href={safeHref(l.url)} target="_blank" rel="noreferrer">Open <ExternalIcon size={12} /></a>
        </div>
      ))}
    </section>
  );
}

/**
 * Deliverables Claude saved in the ticket's outputs folder; markdown is rendered, images, HTML and PDFs previewed, other text shown raw.
 * The ticket's artifacts and share links sit above them.
 */
interface OutputsProps {
  slug: string;
  ticket: Ticket;
  onCount?: (n: number) => void;
  /** File to show first (path relative to outputs), e.g. a mockup clicked in the chat. */
  focus?: string | null;
  /** For a file or tab link while Outputs is open, ask about a half-written comment before running go. */
  followOutput?: React.Ref<(file: string | null, go: () => void) => void>;
  /** The file the user picked (null: back to the list), so the panel can put it in the link. */
  onOpenFile?: (name: string | null) => void;
  /** The questions form `focus` was previewed from: closing goes back to the chat, and a bar flips and picks its mockups. */
  from?: FormPreview | null;
  /** `focus` was opened from the chat, without a form: closing it goes back there too, until another file is picked in the list. */
  fromChat?: boolean;
  /** Back to the Chat tab (closing a reader opened from a form or from the chat). */
  onBackToChat?: () => void;
  /** Shows the Chat tab: something was sent there from a web page. */
  onShowChat?: () => void;
}

export function Outputs(props: OutputsProps) {
  return <TicketOutputs key={JSON.stringify([props.slug, props.ticket.id])} {...props} />;
}

function TicketOutputs({ slug, ticket, onCount, focus, followOutput, onOpenFile, from = null, fromChat = false, onBackToChat, onShowChat }: OutputsProps) {
  const { Who } = useDeskName();
  const look = useLookOnly();
  const ticketId = ticket.id;
  const [files, setFiles] = useState<OutputFile[] | null>(null);
  const [open, setOpen] = useState<string | null>(focus ?? null);
  const listRequest = useRef(0);
  const [error, setError] = useState<string | null>(null);
  // Folders the user flipped from their default (open in a short list, shut in a long one).
  const [flipped, setFlipped] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState("");
  // Narrow (phone or a narrow panel): the list fills the tab and a tapped file opens in a full-height reader.
  const [box, setBox] = useState<HTMLElement | null>(null);
  const [slim, setNarrow] = useState(false);
  // Opened beside the Chat page's chat, a file gets the whole window. It stays the reader there, until it closed and the
  // ticket is small again.
  const [lent, setLent] = useState(() => !!focus && besideChat());
  const narrow = slim || lent;
  const [reading, setReading] = useState(!!focus);
  // A file was opened (tapped or asked for), not just picked by the board to show beside the list.
  const [opened, setOpened] = useState(!!focus);
  useFrameOver("file", lent && reading);
  useEffect(() => {
    if (!lent || reading) return;
    const timer = setTimeout(() => setLent(false), 300);
    return () => clearTimeout(timer);
  }, [lent, reading]);
  const phone = usePhone();
  const bodyRef = useRef<HTMLDivElement>(null);
  // The file asked for by name (a Preview or file link), until the user picks another: found or reported missing, never
  // swapped for another file.
  const asked = useRef(focus ?? null);
  const outputNames = useRef<Set<string> | null>(null);
  useNow();

  useEffect(() => {
    const el = box?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setNarrow(e.contentRect.width <= NARROW));
    ro.observe(el);
    return () => ro.disconnect();
  }, [box]);

  useLayoutEffect(() => {
    onCount?.(0);
    return () => { listRequest.current++; };
  }, []);

  const load = async () => {
    const request = ++listRequest.current;
    let fs: OutputFile[];
    try {
      fs = await api.outputs(slug, ticketId);
    } catch (e) {
      if (request !== listRequest.current) return;
      setError(e instanceof Error ? e.message : String(e));
      setFiles((f) => f ?? []);
      return;
    }
    if (request !== listRequest.current) return;
    setError(null);
    setFiles(fs);
    onCount?.(fs.length);
    const names = new Set(fs.map((f) => f.name));
    outputNames.current = names;
    setOpen((cur) => (cur && names.has(cur) ? cur : null)
      ?? (asked.current ? findOutput(names, asked.current) ?? asked.current : null)
      ?? resultsInOrder(fs.filter(notAuto))[0]?.name
      ?? fs.slice().sort((a, b) => depthOf(a.name) - depthOf(b.name)).find((f) => MARKDOWN.test(f.name))?.name ?? (fs.find(notAuto) ?? fs[0])?.name ?? null);
  };

  const retry = useLoadAgain(error, load);
  useEffect(() => { load(); }, [slug, ticketId]);
  useEffect(() => subscribe((e) => {
    if ((e.type === "ticket.updated" && e.profile === slug && e.ticket.id === ticketId)
      || (e.type === "session.updated" && e.profile === slug && e.id === ticketId)) load();
  }), [slug, ticketId]);

  const current = files?.find((f) => f.name === open);
  // Asked for by name but not in the folder: the reader says so.
  const missing = !!open && !!files && !current;
  const fileKind = !open ? null : missing ? "missing" : IMAGE.test(open) ? "image" : PDF.test(open) ? "pdf" : BINARY.test(open) ? "binary" : HTML.test(open) ? "html" : "text";
  // Match during render so neither the reader nor Share can see the previous file for one frame.
  const path = current && (!narrow || reading) && (fileKind === "text" || fileKind === "html") ? open : null;
  const request = useMemo(() => path ? { path, revision: current?.updatedAt } : null, [path, current?.updatedAt]);
  const [result, setResult] = useState<{ request: NonNullable<typeof request>; text: string; error?: string } | null>(null);
  const [readAgain, setReadAgain] = useState(0);
  const text = result && result.request === request ? result.text : null;
  useEffect(() => {
    if (!request) return;
    let active = true;
    const finish = (text: string, error?: string) => { if (active) setResult({ request, text, error }); };
    api.outputText(slug, ticketId, request.path).then((text) => finish(text), (e) => finish(`Could not load: ${e.message}`, e.message));
    return () => { active = false; };
  }, [slug, ticketId, request, readAgain]);
  const failed = result && result.request === request ? result.error ?? null : null;
  const readRetry = useLoadAgain(failed, () => setReadAgain((n) => n + 1));
  /** The file's own words, for Open in new tab and Share: never the error shown in their place. */
  const whole = failed === null ? text : null;
  // Binary previews have only the listing size. For text, wait for a successful read.
  const empty = useMemo(() => (!path || whole !== null) && isEmptyFile(current?.size, whole),
    [path, whole, current?.size]);
  const kind = empty ? "empty" : fileKind;
  const csv = useCsv(open ?? "", kind === "text" ? whole : null);

  // The path as the AI knows it: the message names the file by it.
  const commentPath = (name: string) => `${ticket.outputDir ?? "outputs"}/${name}`;
  const commentFile = kind === "html" && open && !look ? commentPath(open) : null;
  const fitted = useMemo(() => (kind === "html" && text !== null ? withFit(text) : undefined), [kind, text]);
  const comments = useFileComments({ slug, chatId: ticketId, file: commentFile, html: failed === null ? fitted : undefined });
  // Nothing to pick from: the switch goes off, and comes back with the page.
  useEffect(() => { if (failed !== null) comments.setOn(false); }, [failed]);

  const needle = filter.trim().toLowerCase();
  const shown = useMemo(() => {
    if (!files || !needle) return files ?? [];
    const words = needle.split(/\s+/);
    return files.filter(f => {
      const path = f.name.toLowerCase();
      return words.every(word => path.includes(word));
    });
  }, [files, needle]);
  const tree = useMemo(() => buildTree(shown.filter(notAuto)), [shown]);
  const autos = useMemo(() => shown.filter((f) => !notAuto(f)).sort((a, b) => a.name.localeCompare(b.name)), [shown]);
  // The row that looks open. Where the list fills the tab, nothing is open until the user opened something.
  const marked = !narrow || opened ? open : null;
  // The selected file's folders always stay open; while filtering every match is visible.
  const forcedOpen = useMemo(() => new Set(marked ? (isAutoPicture(marked) ? [AUTO_GROUP] : ancestors(marked)) : []), [marked]);
  const own = useMemo(() => (files ?? []).filter(notAuto), [files]);
  const shutByDefault = isLong(own);
  const featured = useMemo(() => (isLong(own) ? resultsInOrder(own).slice(0, FEATURED_MAX) : []), [own]);
  const isOpen = (path: string) => !!needle || forcedOpen.has(path) || (shutByDefault || path === AUTO_GROUP) === flipped.has(path);
  const toggle = (path: string) => setFlipped((c) => {
    const next = new Set(c);
    if (next.has(path)) next.delete(path); else next.add(path);
    return next;
  });

  const readerOn = narrow && reading && !!open && !!files && (!!current || missing);
  const [fromGroup, setFromGroup] = useState(false);
  const inFeatured = fromGroup && !needle && featured.some(f => f.name === open);
  const order = useMemo(() => inFeatured ? featured.map(f => f.name)
    : [...flatten(tree), ...autos.map(f => f.name)], [inFeatured, featured, tree, autos]);
  const at = open ? order.indexOf(open) : -1;
  const closeReader = () => comments.leave(() => {
    setReading(false);
    if (narrow) onOpenFile?.(null);
  });
  // Opened from a questions form's Preview: closing (Back, the back button, Esc) returns to the chat, on desktop too.
  const fromForm = !!from && !!onBackToChat;
  // The shared ticket's page opens the chat's files here too: the same, without the form's bar (TicketPage.tsx).
  const [ownPick, setOwnPick] = useState(false);
  const toChat = fromForm || (fromChat && !!focus && !ownPick && !!onBackToChat);
  const close = toChat ? () => comments.leave(onBackToChat!) : closeReader;
  useLayer(close, { active: readerOn || toChat, skipInInputs: true });
  // On a phone the Back gesture closes the reader, not the ticket: the reader gets its own history entry. From a form,
  // browser Back on a desktop goes back to the chat too.
  useBackEntry((readerOn && phone) || toChat, close);
  // The form question's options that have a mockup, to flip through and pick from.
  const formFiles = useMemo(() => (fromForm && files ? previewOptions(from!, new Set(files.map((f) => f.name))) : []), [fromForm, from, files]);
  const formAt = formFiles.findIndex((o) => o.file === open);
  const flip = (by: number) => comments.leave(() => {
    asked.current = null;
    const next = flipTo(formFiles, open ?? "", by);
    setOpen(next);
    onOpenFile?.(next);
  });
  const pickShown = () => {
    if (formAt < 0 || !from) return;
    comments.leave(() => {
      pickFromPreview(browserStore(), from, formFiles[formAt].label);
      onBackToChat?.();
    });
  };
  useEffect(() => { bodyRef.current?.scrollTo(0, 0); }, [open]);
  const pick = (name: string, group: boolean) => {
    const go = () => { setFromGroup(group); if (narrow && besideChat()) setLent(true); asked.current = null; setOpen(name); setReading(true); setOpened(true); setOwnPick(true); onOpenFile?.(name); };
    // The row of the file that is open already loses nothing.
    if (name === open) go();
    else comments.leave(go);
  };
  useImperativeHandle(followOutput, () => (file, go) => {
    const name = file && outputNames.current ? findOutput(outputNames.current, file) ?? file : file;
    const follow = () => {
      setFromGroup(false);
      asked.current = file;
      if (name) {
        if (narrow && besideChat()) setLent(true);
        setOpen(name);
        setOpened(true);
      }
      setReading(!!name);
      go();
    };
    if (name && name === open) follow();
    else comments.leave(follow);
  });
  const stepFile = (by: number) => {
    if (at < 0) return;
    comments.leave(() => {
      asked.current = null;
      setFromGroup(inFeatured);
      const next = order[(at + by + order.length) % order.length];
      setOpen(next);
      onOpenFile?.(next);
    });
  };

  const links = ticket.links ?? [];
  const shared = new Set(ticket.shareLinks?.map((l) => l.file));
  const withLinks = (body: React.ReactNode) => (
    <>
      <Links links={links} />
      {!look && <WebPages slug={slug} ticket={ticket} onChat={() => onShowChat?.()} />}
      {body}
    </>
  );
  if (files === null) return withLinks(<div className="muted"><span className="spinner" /> Loading…</div>);
  if (error && !files.length) {
    return withLinks(
      <div className="banner error inline load-error" role="alert">
        Couldn't load the outputs: {error} <button className="link-btn" onClick={retry}>Retry</button>
      </div>,
    );
  }
  if (!files.length && !missing) return withLinks(<div className="muted">No output files yet. Research and writing tasks save their report here.</div>);

  const pad = (depth: number) => ({ paddingLeft: `calc(var(--sp-3) + ${depth} * var(--sp-4))` });
  /** A folder's row, or the automatic pictures' one: a tap opens or shuts it. */
  const groupRow = (key: string, title: string, name: string, count: number, depth: number) => (
    <button className="tree-row" style={pad(depth)} title={title} role="treeitem" aria-expanded={isOpen(key)}
      disabled={!!needle || forcedOpen.has(key)} onClick={() => toggle(key)}>
      <span className="tree-caret" aria-hidden>{isOpen(key) ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}</span>
      <span className="tree-dir output-name">{name}</span>
      <span className="output-count muted small">{count}</span>
    </button>
  );
  const renderFolder = (d: Folder, depth: number): React.ReactNode => (
    <>
      {d.folders.map((s) => (
        <div key={s.path} role="none">
          {groupRow(s.path, s.path, s.name, s.count, depth)}
          {isOpen(s.path) && <div role="group">{renderFolder(s, depth + 1)}</div>}
        </div>
      ))}
      {d.files.map((f) => fileRow(f, depth, depth > 0 || tree.folders.length > 0))}
    </>
  );
  const fileRow = (f: OutputFile, depth: number, caret: boolean, inGroup = false) => (
        <div key={`${inGroup ? "r:" : ""}${f.name}`} className={`output-row${f.name === marked ? " selected" : ""}`} role="none">
          {/* One line: name, then the age on the right; size, full time and "shared" in the tooltip. Drag it into Slack or Finder. */}
          <button className={`tree-row output-file${f.name === marked ? " selected" : ""}`} style={pad(depth)}
            title={`${f.name}\n${kb(f.size)} · updated ${fullTime(f.updatedAt)}${shared.has(f.name) ? "\nShared as a claude.ai page" : ""}`}
            role="treeitem" aria-selected={f.name === marked} onClick={() => pick(f.name, inGroup)}
            draggable={!look} onDragStart={(e) => dragFile(e, slug, ticketId, f.name)}>
            {caret && <span className="tree-caret" aria-hidden />}
            <span className="tree-icon" aria-hidden>{fileIcon(f.name)}</span>
            <RowName comments={!look && HTML.test(f.name) ? mockKey(slug, ticketId, commentPath(f.name)) : null}>
              {baseName(f.name)}
              {inGroup && f.name.includes("/") && <span className="output-dir"> {f.name.slice(0, f.name.lastIndexOf("/"))}</span>}
            </RowName>
            <span className="output-age muted">{timeAgo(f.updatedAt)}</span>
          </button>
          {!look && <ShareMenu slug={slug} ticket={ticket} name={f.name} variant="dots" text={f.name === open ? whole : undefined} />}
        </div>
  );
  const featuredGroup = featured.length > 0 && !needle && (
    <div role="group" aria-label="Reports and recent" className="output-featured">
      <div className="output-group-head">Reports and recent</div>
      {featured.map((f) => fileRow(f, 0, false, true))}
      <div className="output-group-head">All files</div>
    </div>
  );

  const rawUrl = open ? api.outputUrl(slug, ticketId, open) : "";
  const binaryNote = (
    <div className="output-binary muted">
      No preview for this file ({kb(current?.size ?? 0)}). <a href={open ? api.outputDownloadUrl(slug, ticketId, open) : ""} download={baseName(open ?? "")}>Download</a>
    </div>
  );

  const view = (
    <div className={`output-view${kind === "html" || kind === "pdf" ? ` ${kind}` : ""}${readerOn ? " reader" : ""}`} role={readerOn ? "dialog" : undefined} aria-label={readerOn ? baseName(open ?? "") : undefined}>
      {open && (
        <div className="output-bar">
          {(readerOn || toChat) && (
            <button className="output-back" onClick={close} aria-label={toChat ? "Back to the chat" : "Back to the files"}>
              <ChevronLeftIcon size={14} /> {toChat ? "Chat" : "Files"}
            </button>
          )}
          <span className="output-bar-name" title={ticket.outputDir ? `${ticket.outputDir}/${open}` : open}>{baseName(open)}</span>
          {kind === "html" && !look && <CommentSwitch c={comments} />}
          {kind === "html" && (
            <OpenInTab name={open} html={whole} />
          )}
          {!missing && (look
            ? <a className="btn small output-download" href={api.outputDownloadUrl(slug, ticketId, open)} download={baseName(open)}><DownloadIcon size={14} /> Download</a>
            : <ShareMenu slug={slug} ticket={ticket} name={open} variant="button" plain={comments.on} text={fileKind === "text" || fileKind === "html" ? whole : undefined} />)}
        </div>
      )}
      <div className="output-body" ref={bodyRef} {...(csv && csvRegion(baseName(open!)))}>
      {missing ? (
        <div className="output-missing" role="status">
          <b>This file isn't in the Outputs folder</b>
          <span className="output-missing-name">{open}</span>
          <span className="muted small">{Who} may not have saved it, or saved it under another name.</span>
        </div>
      ) : empty ? <EmptyFile /> : kind === "html" ? (
        failed !== null ? <LoadState error={failed} onRetry={() => { setResult(null); readRetry(); }} />
          : text === null ? <div className="muted output-html-note">Loading…</div>
          : <iframe className="output-html" sandbox="allow-scripts" ref={comments.frame} srcDoc={comments.doc ?? withFit(text)} title={`Preview of ${open}`} />
      ) : kind === "pdf" ? (
        <PdfView key={`${open}@${current?.updatedAt ?? ""}`} url={rawUrl} name={baseName(open ?? "")} downloadUrl={api.outputDownloadUrl(slug, ticketId, open!)} />
      ) : kind === "image" ? (
        <div className="output-image"><img src={`${rawUrl}?v=${encodeURIComponent(current?.updatedAt ?? "")}`} alt={open ?? ""} /></div>
      ) : kind === "binary" ? binaryNote
        : text === null || csv === undefined ? <div className="muted">Loading…</div>
        : text.slice(0, 8000).includes("\0") ? binaryNote
        : csv ? <CsvTable csv={csv} name={baseName(open!)} download={api.outputDownloadUrl(slug, ticketId, open!)} />
        : open && MARKDOWN.test(open) ? <Markdown text={text} wholeLinks />
        : <pre>{text.length > 200_000 ? text.slice(0, 200_000) + "\n…(truncated)" : text}</pre>}
      </div>
      {kind === "html" && !look && <CommentBar c={comments} />}
      {comments.editor}
      {formAt >= 0 && from && (() => {
        const picked = isPicked(browserStore(), from, formFiles[formAt].label);
        return (
          <DesignPickBar at={formAt} count={formFiles.length} onFlip={flip} picked={picked} onUse={pickShown}
            title={picked && (from.questions[from.step]?.multiSelect || loadProgress(browserStore(), from).answers[from.step]?.other.trim()) ? "Picked: tap to unpick it" : `Pick ${formFiles[formAt].label} in the form`} />
        );
      })()}
      {readerOn && !fromForm && at >= 0 && order.length > 1 && (
        <div className="output-pager">
          <button className="link-btn" onClick={() => stepFile(-1)}><ChevronLeftIcon size={12} /> Previous</button>
          <span className="muted small">{at + 1} of {order.length}</span>
          <button className="link-btn" onClick={() => stepFile(1)}>Next <ChevronRightIcon size={12} /></button>
        </div>
      )}
    </div>
  );
  // Over the whole ticket panel, so the header, banner and tabs make room for the file.
  const panel = box?.closest<HTMLElement>(".panel") ?? document.body;

  return withLinks(
    <div className={`outputs${narrow ? " narrow" : ""}`} ref={setBox}>
      <div className="output-side">
        {files.length > FILTER_MIN && (
          <div className="file-filter">
            <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter outputs…" aria-label="Filter outputs"
              onKeyDown={(e) => { if (e.key === "Escape" && filter) { e.preventDefault(); e.stopPropagation(); setFilter(""); } }} />
            {filter && <button className="search-clear" aria-label="Clear filter" onClick={() => setFilter("")}><CloseIcon size={12} /></button>}
          </div>
        )}
        <nav className="file-tree output-files" aria-label="Outputs" role="tree">
          {featuredGroup}
          {shown.length ? <>
            {renderFolder(tree, 0)}
            {autos.length > 0 && (
              <div role="none">
                {groupRow(AUTO_GROUP, "Pictures the board's browser took while the AI worked", "Pictures taken while working", autos.length, 0)}
                {isOpen(AUTO_GROUP) && <div role="group">{autos.map((f) => fileRow(f, 1, true))}</div>}
              </div>
            )}
          </> : <div className="tree-note muted small">{files.length ? "No matches" : "No output files yet"}</div>}
        </nav>
      </div>
      {!narrow && view}
      {readerOn && createPortal(view, panel)}
    </div>,
  );
}
