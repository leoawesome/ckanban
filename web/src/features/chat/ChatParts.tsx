import { useDeskName } from "../ticket/DeskName";
import { useEffect, useId, useMemo, useState } from "react";
import { type SessionEntry, type Ticket } from "../../lib/api";
import { ChevronDownIcon, CopyIcon, DownloadIcon, FileTextIcon, MoreIcon } from "../../components/icons";
import { MoreSheet } from "../../app/PhoneNav";
import { replyText } from "../ticket/simplifyText";
export type { Block } from "./chatTurns";
import { type Block, taskLine, wakeLabel } from "./chatTurns";
import { commandNote, messageCommand, type SlashCommand } from "./slashText";
import { norm } from "../../lib/pendingBubbles";
import { baseName, dirName } from "../../lib/share";
import { isAnswersMessage, repeatsForm, shownAnswers } from "../ticket/questionForms";
import { fullTime, timeAgo } from "../../lib/time";
import { Markdown } from "./Transcript";
import { usePhone } from "../../hooks/usePhone";
import { PhotoViewer } from "../../components/PhotoViewer";
import { arrangeFiles, filesInWords } from "../files/fileCards";
import { fileIcon } from "../files/fileIcon";
import { PhotoThumbs } from "../ticket/QuestionPhotos";
import { splitFileName } from "./filePaths";

/** File rows shown under one reply; the rest are in the Outputs tab. */
const MAX_FILE_CARDS = 8;

/** m:ss (h:mm:ss past an hour) since `iso`. */
export function clock(iso: string, now: number): string {
  const s = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 1000));
  const mm = String(Math.floor((s % 3600) / 60)), ss = String(s % 60).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mm.padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}

/**
 * The background tasks the run started and that still run, as one folded bar above the message box: a spinner,
 * "2 background tasks running" and the longest running time. A tap opens the list, one line per task with its timer
 * (commands in monospace, cut with "…"). It stays while Claude answers a new message, until the tasks or the run end.
 */
export function BackgroundBar({ tasks }: { tasks: NonNullable<Ticket["waitingOn"]> }) {
  const { Who } = useDeskName();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const oldest = tasks.reduce((a, t) => (t.startedAt < a ? t.startedAt : a), tasks[0].startedAt);
  return (
    <div className={`bg-bar${open ? " open" : ""}`}>
      <button type="button" className="bg-bar-head" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((o) => !o)}>
        <span className="spinner" aria-hidden />
        <span className="bg-bar-title" aria-live="polite">{tasks.length === 1 ? "1 background task running" : `${tasks.length} background tasks running`}</span>
        <span className="bg-bar-time" title={`Running since ${fullTime(oldest)}`}>{clock(oldest, now)}</span>
        <ChevronDownIcon size={16} className="icon bg-bar-chev" />
      </button>
      {open && (
        <div id={listId} className="bg-bar-list">
          {tasks.map((t) => {
            const line = taskLine(t.description);
            return (
              <div key={t.id} className="bg-bar-item" title={t.description}>
                <span className="bg-bar-desc">{line.command ? <code>{line.text}</code> : line.text}</span>
                <span className="bg-bar-time" title={`Started ${fullTime(t.startedAt)}`}>{clock(t.startedAt, now)}</span>
              </div>
            );
          })}
          <div className="bg-bar-note">{Who} carries on by itself when they finish.</div>
        </div>
      )}
    </div>
  );
}

/** A message the user sent: a slash command shows as a chip with what runs it, anything else as markdown. */
export function UserText({ text, commands, command }: { text: string; commands: SlashCommand[] | null; command?: string }) {
  const c = command ? commands?.find((x) => x.name === command) ?? null : messageCommand(text, commands);
  // A form's answers show their pictures small: the answered form above has them too.
  if (!command && !c) return isAnswersMessage(text) ? <div className="said-answers"><Markdown text={shownAnswers(text)} /></div> : <Markdown text={text} />;
  const name = command ?? c!.name;
  const args = text.trim().slice(name.length + 1).trim();
  return (
    <>
      <div className="cmd-line"><span className="cmd-chip">/{name}</span>{args && <span className="cmd-args">{args}</span>}</div>
      <div className="cmd-note">{commandNote(c)}</div>
    </>
  );
}

/** A message the board sent by itself (status refresh, tool ticket updates): one grey line that opens to the full text. */
export function WakeNote({ entry: e, old }: { entry: SessionEntry; old: boolean }) {
  return (
    <details className={`chat-note wake-note${old ? " inherited" : ""}`}>
      <summary>{wakeLabel(e.wake ?? "")}{e.at && <span title={fullTime(e.at)}> · {timeAgo(e.at)}</span>}</summary>
      {e.text && <div className="wake-body"><Markdown text={e.text} /></div>}
    </details>
  );
}

/** Who a block is from, for grouping rows into turns. */
export function speaker(b: Block): string {
  if (b.kind !== "entry") return "claude";
  const e = b.e;
  if (e.kind === "board") return "board";
  if (e.huddleId) return "huddle";
  if (e.share?.ids.length) return `share:${e.uuid}`;
  if (e.peer?.ticketId) return `peer:${e.peer.ticketId}`;
  if (e.peer?.automation) return `automation:${e.peer.automation}`;
  if (e.peer?.outside) return `outside:${e.peer.outside}`;
  if (e.role === "user") return "user";
  return e.commandOutput ? "command" : "claude";
}

/** Copied history of a branched ticket: entries from before the branch point (at = the branch time). */
/** Old chats the user already chose to send to, by ticket: the reply (cache.at) they confirmed for; asked once per old period. */
export const oldChatOk = new Map<string, string>();
/** At most this many tickets in oldChatOk (oldest out): it would otherwise grow with every old chat sent to. */
export const OLD_CHAT_OK_MAX = 200;
/** The message box's footer names an old chat only above this size; smaller ones just get the ask at Send. */
export const OLD_LINE_MIN_TOKENS = 100_000;

export { before } from "./branchPoint";
import { before } from "./branchPoint";

/** The cards that come with a reply. One rule for all: each is drawn after the last reply of its turn (group, chatTimeline). */
export const CARDS = ["questions", "proposal", "branch", "huddle", "deletion", "scheduleDeletion", "helperRule", "teammate", "squad", "automation", "keys", "connect"] as const;

/**
 * Tool calls (and subagents) in a row fold into one block; a branch point (splitAt) starts a new one. A reply that
 * only repeats the questions form of the same run is left out: the form already says it. A message's cards are a block of
 * their own (`card`), so they can go after the turn's last reply while its text stays where it was said.
 */
export function group(entries: SessionEntry[], splitAt?: string): Block[] {
  const out: Block[] = [];
  let form: SessionEntry["questions"] = undefined;
  entries.forEach((e, index) => {
    if (e.role === "user" || e.kind === "board") form = undefined;
    if (e.questions) form = e.questions;
    else if (form && e.role === "assistant" && e.kind === "text" && !e.commandOutput && !CARDS.some((k) => e[k]) && repeatsForm(replyText(e.text), form)) return;
    const prev = out.at(-1);
    if (e.kind === "tool" || e.kind === "agent" || e.kind === "workflow") {
      const kind = e.kind === "tool" ? "tools" : e.kind === "agent" ? "agents" : "workflows";
      if (prev?.kind === kind && before(prev.items[0], splitAt) === before(e, splitAt)) prev.items.push(e);
      else out.push({ kind, items: [e] });
    } else {
      const card = e.role === "assistant" && CARDS.some((k) => e[k]);
      if (!card || replyText(e.text)) out.push({ kind: "entry", e, index });
      if (card) out.push({ kind: "entry", e, index, card: true });
    }
  });
  return out;
}

export const HANDOFF_RETRY_MS = 500;
// A sent message shows "sending" until the loaded conversation has it. Live updates normally reload it, but they can
// be missed (a board restart, a daemon frozen on a busy Mac, a dropped connection), so while one waits the chat
// checks again this often on its own.
export const SENDING_RECHECK_MS = 3000;

export const UNREADABLE = { questions: "questions", proposal: "ticket proposal", tickets: "proposed tickets" } as const;

/** What the Resend button sends: the same content again, through the matching tool (none for an old reply's proposed tickets: that tool is gone). */
export const RESEND = {
  questions: "The board couldn't read your questions. Please resend them with the ask_questions tool.",
  proposal: "The board couldn't read your ticket proposal. Please resend it with the propose_ticket tool.",
} as const;

/** What Retry under a failed run sends. */
export const RETRY = "That run stopped with an error. Please try again from where you stopped.";

export const REFINE = (s: Ticket["status"]) => s === "backlog" || s === "planning";

interface ReplyFile { name: string; size: number; updatedAt: string }

/**
 * The files a reply wrote: results first, then other files, one compact row each (icon by kind, name cut in its middle,
 * size, Open; Copy file and Download behind ⋯ on a phone, beside Open on a wider screen), then the pictures as one row
 * of thumbnails that open the photo viewer. A picture that won't load is a row too. More than two entries (the pictures
 * are one) fold into a row that says what is inside.
 */
export function ChatFiles({ files, canCopy, pictureUrl, onOpen, onMore, onCopy, onDownload }: {
  files: ReplyFile[]; canCopy: boolean; pictureUrl: (f: ReplyFile) => string;
  /** onOpen: shows the file over the chat. onMore: shows the rest of the files in the Outputs tab, from this one;
   *  without it (a task's side panel has no tabs) the rest unfold here. */
  onOpen: (name: string) => void; onMore?: (name: string) => void; onCopy: (name: string) => void; onDownload: (name: string) => void;
}) {
  const phone = usePhone();
  // Null until the user taps: then the number of entries decides, also when files join or move to a newer reply.
  const [flipped, setFlipped] = useState<boolean | null>(null);
  const [all, setAll] = useState(false);
  const [menu, setMenu] = useState<string | null>(null);
  // Pictures that failed to load, by address (a new version of the file has another one).
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set());
  // The addresses as they were at the tap: a picture that fails in the viewer must not shift the others.
  const [viewing, setViewing] = useState<{ photos: string[]; names: string[]; at: number } | null>(null);
  const { rows, pictures } = useMemo(() => arrangeFiles(files, (f) => broken.has(pictureUrl(f))), [files, broken]);
  const fail = (src: string) => setBroken((s) => (s.has(src) ? s : new Set(s).add(src)));
  const folds = rows.length + (pictures.length ? 1 : 0) > 2;
  const open = !folds || flipped === true;
  const photos = pictures.map(pictureUrl);
  const names = pictures.map((f) => baseName(f.name));
  return (
    <div className="chat-files">
      {folds && (
        <button className="chat-files-head" aria-expanded={open} onClick={() => setFlipped(!open)}>
          <FileTextIcon size={14} /><span>{filesInWords(files)}</span><span className="fold-chev side" aria-hidden>▸</span>
        </button>
      )}
      {open && rows.slice(0, all ? undefined : MAX_FILE_CARDS).map((f) => {
        const name = splitFileName(baseName(f.name));
        return (
          <div key={f.name} className="chat-file">
            {fileIcon(f.name)}
            <b title={f.name}>
              {dirName(f.name) && <span className="chat-file-dir">{dirName(f.name)}</span>}
              <span className="cut-file"><span className="cut-stem">{name.stem}</span><span className="cut-tail">{name.tail}</span></span>
            </b>
            <span className="muted small chat-file-size">{kb(f.size)}</span>
            <span className="chat-file-actions">
              <button className="btn small view" aria-label={`Open ${baseName(f.name)}`} onClick={() => onOpen(f.name)}>Open</button>
              {phone && !canCopy ? (
                <button className="btn small icon-only chat-file-more" aria-label={`Download ${baseName(f.name)}`} title="Download"
                  onClick={() => onDownload(f.name)}><DownloadIcon size={16} /></button>
              ) : phone ? (
                <button className="btn small icon-only chat-file-more" aria-label={`More for ${baseName(f.name)}`} aria-haspopup="menu"
                  onClick={() => setMenu(f.name)}><MoreIcon size={16} /></button>
              ) : <>
                {canCopy && <button className="btn small" onClick={() => onCopy(f.name)}>Copy file</button>}
                <button className="btn small" onClick={() => onDownload(f.name)}>Download</button>
              </>}
            </span>
          </div>
        );
      })}
      {open && !all && rows.length > MAX_FILE_CARDS && (
        <button className="link-btn small chat-more-files" onClick={() => (onMore ? onMore(rows[MAX_FILE_CARDS].name) : setAll(true))}>
          +{rows.length - MAX_FILE_CARDS} more files{onMore && " in the Outputs tab"}
        </button>
      )}
      {open && photos.length > 0 && (
        <div className="qphotos">
          <PhotoThumbs photos={photos} names={names} broken={broken} onBroken={fail} onOpen={(at) => setViewing({ photos, names, at })} />
        </div>
      )}
      {viewing && <PhotoViewer photos={viewing.photos} names={viewing.names} start={viewing.at} broken={broken} onBroken={fail} onClose={() => setViewing(null)} />}
      {menu && (
        <MoreSheet label={baseName(menu)} onClose={() => setMenu(null)} items={[
          ...(canCopy ? [{ label: "Copy file", icon: <CopyIcon />, onSelect: () => onCopy(menu) }] : []),
          { label: "Download", icon: <DownloadIcon />, onSelect: () => onDownload(menu) },
        ]} />
      )}
    </div>
  );
}

function kb(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Whether a message the user sent is in the session file yet. */
export const delivered = (entries: SessionEntry[], text: string) => entries.some((e) => e.role === "user" && norm(e.text) === norm(text));

/** Opening a chat uses the outputs list the ticket panel asked for this recently (outputsOnce.ts). */
export const OPEN_REUSE_MS = 5000;

/** How long the notes beside the conversation wait for the steps' chats and the status after the conversation is in. */
export const SIDE_WAIT_MS = 3000;

/**
 * The ticket's single conversation with Claude, like the terminal: everything in the session
 * (terminal chat, board runs, messages typed here) in one timeline, plus a box to send more.
 */
/** Stop Claude with instant feedback: "Stopping…" from the click until the run is gone. */
