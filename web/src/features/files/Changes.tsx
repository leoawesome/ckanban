import { createPortal } from "react-dom";
import { useLookOnly } from "../../lib/lookOnly";
import { useDeskName } from "../ticket/DeskName";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { api, type DiffFile, type DiffLine, type SentComment, type Ticket, type TicketDiff } from "../../lib/api";
import { anchorLine, baseName, buildTree, commentId, isOpen, isReviewComments, reviewKey, reviewMessage, shownState, treeOrder, withSent, type ReviewComment, type ShownState, type TreeDir } from "../ticket/review";
import { browserStore, forget, loadSaved } from "../../lib/drafts";
import { useLoadAgain } from "../../hooks/useLoadAgain";
import { usePersistentState } from "../../hooks/usePersistentState";
import { useMedia, usePhone } from "../../hooks/usePhone";
import { useLayer } from "../../lib/layers";
import { useBackEntry } from "../../app/backEntry";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { MenuSheet } from "../../components/MenuSheet";
import { TapTip } from "../../components/TapTip";
import { TicketText } from "../../components/TicketText";
import { CheckIcon, ChevronLeftIcon, MoreIcon, PenIcon, RefreshIcon } from "../../components/icons";
import { comparedWith, fileCount, showTree } from "./changesText";
import { DiscardDraft } from "./MockComments";
import { ownWords } from "./commentStore";
import { stepIndex } from "../../app/keynav";

/**
 * The ticket worktree's diff for the Changes tab. Lives in the drawer so the tab can show the file
 * count before it is opened; reloads when a run ends or the ticket moves.
 */
export function useTicketDiff(slug: string, ticket: Ticket) {
  const [diff, setDiff] = useState<(TicketDiff & { hidden?: Set<string> }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [ignoreWs, setIgnoreWs] = useState(false);
  const [tick, setTick] = useState(0);
  const [none, setNone] = useState(false);
  const seq = useRef(0);
  const running = !!ticket.running;
  // The shared page isn't told where the ticket's folder is: its answer says whether there are changes.
  const look = useLookOnly();
  const has = look || hasChanges(ticket);
  useEffect(() => {
    const n = ++seq.current;
    if (!has) {
      setDiff(null);
      return;
    }
    setLoading(true);
    api.diff(slug, ticket.id, ignoreWs)
      .then(async (d) => {
        if (n !== seq.current) return;
        // A missing path can also mean the file was put back. Check the current
        // unfiltered list only when there is a disappearance to explain.
        const visible = new Set(d.files.map(f => f.path));
        let hidden: Set<string> | undefined;
        if (ignoreWs && !d.note && (!visible.size || diff?.hidden?.size || diff?.files.some(f => !f.more && !visible.has(f.path)))) {
          const full = await api.diff(slug, ticket.id, false);
          if (n !== seq.current) return;
          hidden = new Set(full.files.filter(f => !f.more && !visible.has(f.path)).map(f => f.path));
        }
        setDiff({ ...d, hidden });
        setError(null);
        setNone(false);
      })
      .catch((e) => {
        if (n !== seq.current) return;
        // It always asks there; a board with nothing to compare refuses (400, 404), which is no fault to a reader.
        if (look && (e.status === 400 || e.status === 404)) { setDiff(null); setError(null); setNone(true); }
        else setError(e.message);
      })
      .finally(() => { if (n === seq.current) setLoading(false); });
  }, [slug, ticket.id, has, ignoreWs, running, ticket.status, tick]);
  const reload = useLoadAgain(error, () => setTick((t) => t + 1));
  /** none: the board can't compare this ticket's folder with anything. */
  return { diff, error, loading, ignoreWs, setIgnoreWs, reload, none };
}

export type DiffState = ReturnType<typeof useTicketDiff>;

/** The ticket's changes can be shown: it has a worktree, or works in the board's folder since a known commit. */
const hasChanges = (t: Ticket) => !!t.worktree || (!!t.baseSha && !t.workdir);


/**
 * The ticket's Changes tab, and the Changes panel in the side column: changed files on the left (grouped by folder once
 * there are many), the selected file's diff with line comments on the right. Comments not sent yet stay in this browser;
 * sent ones live on the ticket (`review`) with their state (waiting, fixed, open) and Claude's note. On a phone, or `compact` (the side column),
 * one pane at a time: the list, then the tapped file's diff with Back.
 */
export function Changes({ slug, ticket, state, onSent, onError, compact = false }: {
  slug: string;
  ticket: Ticket;
  state: DiffState;
  /** One pane at a time, as on a phone (the side panel column). */
  compact?: boolean;
  /** The comments went to Claude as one chat message. */
  onSent: () => void;
  onError: (msg: string) => void;
}) {
  const { who, Who } = useDeskName();
  const look = useLookOnly();
  const { diff, error, loading, ignoreWs, setIgnoreWs, reload } = state;
  const [comments, setComments] = usePersistentState<ReviewComment[]>(look ? null : reviewKey(slug, ticket.id), () => [], (v) => !v.length, isReviewComments);
  const draftPrefix = look ? null : reviewKey(slug, ticket.id) + ".draft.";
  const [activeDraft, setActiveDraft] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const onPhone = usePhone();
  const phone = onPhone || compact;
  // Phone (or compact): the diff covers the list after a tap on a file.
  const [reading, setReading] = useState(false);
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [sending, setSending] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const files = diff?.files ?? [];
  const asTree = showTree(files.length);
  const tree = useMemo(() => buildTree(files), [files]);
  const ordered = useMemo(() => (asTree ? treeOrder(tree) : files.slice().sort((a, b) => a.path.localeCompare(b.path))), [tree, files, asTree]);
  const hidden = picked && diff?.hidden?.has(picked) ? picked : null;
  const file = hidden ? null : files.find((f) => f.path === picked) ?? ordered[0] ?? null;
  const allHidden = !files.length && !!diff?.hidden?.size;
  const sent: ReviewComment[] = look ? [] : ticket.review ?? [];
  const running = !!ticket.running;
  const openSent = sent.filter((c) => isOpen(c, running));
  const fixedCount = sent.filter((c) => c.state === "fixed").length;
  const waitingCount = sent.filter((c) => shownState(c, running) === "waiting").length;
  // Comments that still need something: added comments, and sent ones not marked fixed.
  const countFor = (path: string) => comments.filter((c) => c.path === path).length + sent.filter((c) => c.path === path && c.state !== "fixed").length;
  const inFolder = !look && !ticket.worktree;
  const diffOn = phone && reading && !!(file || hidden);
  useLayer(() => setReading(false), { active: diffOn, skipInInputs: true });
  // On a phone the Back gesture closes the file, not the ticket. Only a real phone: in the side column, browser Back stays as it was.
  useBackEntry(diffOn && onPhone, () => setReading(false));
  useLayer(() => setMenu(false), { active: menu });
  useEffect(() => {
    if (!menu) return;
    const away = (e: MouseEvent) => { if (!menuRef.current?.contains(e.target as Node)) setMenu(false); };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [menu]);

  const saveSent = (list: ReviewComment[]) => api.setReview(slug, ticket.id, list.length ? (list as SentComment[]) : null);
  const send = async () => {
    if (!comments.length || sending) return;
    setSending(true);
    // Ids Claude answers by; drafts written before sent comments were kept get one now.
    const fresh = comments.map((c) => (c.id.startsWith("c_") ? c : { ...c, id: commentId() }));
    try {
      await saveSent(withSent(sent, fresh));
      try {
        await api.chat(slug, ticket.id, reviewMessage(fresh), { typed: false, own: ownWords(fresh.map((c) => c.text)) });
      } catch (e) {
        await saveSent(sent).catch(() => {});
        throw e;
      }
      setComments([]);
      // onSent switches tabs and unmounts this before the persisted state would save the empty list.
      forget(browserStore(), reviewKey(slug, ticket.id));
      onSent();
    } catch (e: any) {
      onError(`Comments not sent: ${e.message}`);
    } finally {
      setSending(false);
    }
  };
  const sendOpen = async () => {
    if (!openSent.length || sending) return;
    setSending(true);
    try {
      await saveSent(sent.map((c) => (isOpen(c, running) ? { ...c, state: "sent" as const, note: undefined } : c)));
      try {
        await api.chat(slug, ticket.id, reviewMessage(openSent, true), { typed: false });
      } catch (e) {
        await saveSent(sent).catch(() => {});
        throw e;
      }
      onSent();
    } catch (e: any) {
      onError(`Comments not sent: ${e.message}`);
    } finally {
      setSending(false);
    }
  };
  const mark = (id: string, fixed: boolean) => {
    api.answerReview(slug, ticket.id, [{ id, fixed }]).catch((e) => onError(`Couldn't mark the comment: ${e.message}`));
  };
  const removeSent = (id: string) => {
    saveSent(sent.filter((c) => c.id !== id)).catch((e) => onError(`Couldn't remove the comment: ${e.message}`));
  };
  const clearFixed = () => {
    saveSent(sent.filter((c) => c.state !== "fixed")).catch((e) => onError(`Couldn't clear the comments: ${e.message}`));
  };

  const sendLabel = `Send ${comments.length} comment${comments.length === 1 ? "" : "s"} to`;
  const summary = sentSummary(sent.length, fixedCount, openSent.length, waitingCount);
  const fileRow = (f: DiffFile, label: string, depth: number) => {
    const n = countFor(f.path);
    // One pane: nothing is open until a file is picked. Beside the diff, the file it shows is marked.
    const on = (phone ? picked : file?.path) === f.path;
    return (
      <button key={f.path} className={`changes-file ${on ? "on" : ""}`} style={{ paddingLeft: `calc(var(--sp-4) + ${depth} * var(--sp-4))` }}
        onClick={() => { setPicked(f.path); setReading(true); }} title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>
        <span className={`diff-st st-${f.status}`}>{f.status}</span>
        <FileLabel label={label} />
        {draftPrefix && <DraftMark storageKey={draftPrefix + f.path} active={activeDraft === draftPrefix + f.path} />}
        {n > 0 && <span className="changes-cmt-count" title={`${n} comment${n > 1 ? "s" : ""}`}>{n}</span>}
        {!f.binary && (f.additions > 0 || f.deletions > 0) && (
          <span className="changes-file-count" aria-label={`${f.additions} lines added, ${f.deletions} removed`}>
            {f.additions > 0 && <span className="diff-add">+{f.additions}</span>}
            {f.deletions > 0 && <span className="diff-del">−{f.deletions}</span>}
          </span>
        )}
      </button>
    );
  };
  const dirRows = (d: TreeDir<DiffFile>, depth: number): React.ReactNode[] => [
    ...d.dirs.flatMap((sub) => {
      const shut = collapsed.has(sub.path);
      const toggle = () => setCollapsed((s) => {
        const next = new Set(s);
        if (shut) next.delete(sub.path);
        else next.add(sub.path);
        return next;
      });
      return [
        <button key={`d:${sub.path}`} className="changes-dir" style={{ paddingLeft: `calc(var(--sp-4) + ${depth} * var(--sp-4))` }} onClick={toggle} aria-expanded={!shut}>
          <span className="changes-caret">{shut ? "▸" : "▾"}</span><span className="changes-file-name">{sub.name}</span>
        </button>,
        ...(shut ? [] : dirRows(sub, depth + 1)),
      ];
    }),
    ...d.files.map((f) => fileRow(f, baseName(f.path), depth)),
  ];

  if (!look && !hasChanges(ticket)) {
    return <div className="panel-scroll muted small changes-none">No version history for this folder, so changes can't be shown. {Who}'s summary lists the files it changed.</div>;
  }
  if (!diff) {
    return <div className="panel-scroll muted small">{error ? (
      <div className="banner error inline load-error" role="alert">
        Couldn't load the changes: {error} <button className="link-btn" onClick={reload}>Retry</button>
      </div>
    ) : "Loading changes…"}</div>;
  }

  return (
    <div className="changes">
      <div className="changes-bar">
        {/* The version names (origin/main, ck/t_…) only in the tooltip: users read "main version", not refs. */}
        <TapTip className="changes-count" tip={comparedWith(diff, inFolder)}>
          {fileCount(files.length)} <span className="diff-add">+{diff.additions}</span> <span className="diff-del">−{diff.deletions}</span>
        </TapTip>
        <span className="spacer" />
        {error && <span className="changes-err" title={error}>Refresh failed</span>}
        <button className="icon-btn changes-icon" onClick={reload} disabled={loading} aria-label="Refresh" title={loading ? "Loading…" : "Refresh"}>
          <RefreshIcon size={14} className={loading ? "changes-spin" : undefined} />
        </button>
        <div className="changes-more" ref={menuRef}>
          <button className={`icon-btn changes-icon${ignoreWs ? " on" : ""}`} aria-label="More" title="More" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
            <MoreIcon size={16} />
          </button>
          {menu && (
            <MenuSheet onClose={() => setMenu(false)}>
              <div className="changes-menu" role="menu">
                <button role="menuitemcheckbox" aria-checked={ignoreWs} className="menu-item" onClick={() => {
                  if (!ignoreWs && (!phone || diffOn) && file) setPicked(file.path);
                  setIgnoreWs(!ignoreWs); setMenu(false);
                }}>
                  <span className="menu-icon" aria-hidden>{ignoreWs && <CheckIcon size={14} />}</span>
                  <span className="menu-label">Hide whitespace changes</span>
                </button>
              </div>
            </MenuSheet>
          )}
        </div>
      </div>
      {diff.note ? (
        <div className="panel-scroll muted small changes-none">{diff.note}</div>
      ) : allHidden && (!hidden || (phone && !diffOn)) ? (
        <div className="panel-scroll muted small">Only whitespace changes in these files, hidden now.</div>
      ) : files.length === 0 && !hidden ? (
        <div className="panel-scroll muted small">No changes yet.</div>
      ) : (
        <div className={`changes-body${diffOn ? " reading" : ""}`}>
          {!diffOn && (
            <div className="changes-side">
              <div className="changes-files">
                {asTree ? dirRows(tree, 0) : ordered.map((f) => fileRow(f, f.path, 0))}
              </div>
            </div>
          )}
          {(!phone || diffOn) && (
            // A box per file: the next one starts at its top.
            <div key={hidden ?? file?.path} className="changes-diff">
              {diffOn && <button className="changes-back" onClick={() => setReading(false)}><ChevronLeftIcon size={14} /> Files</button>}
              {hidden && <>
                <FileHead path={hidden} />
                <div className="diff-note muted small">{allHidden ? "Only whitespace changes in these files, hidden now." : "Only whitespace changes, hidden now."}</div>
              </>}
              {file && <FileDiff key={file.path} draftKey={draftPrefix && draftPrefix + file.path} onDraft={setActiveDraft} file={file} narrow={phone} comments={comments.filter((c) => c.path === file.path)} setComments={setComments}
                sent={sent.filter((c) => c.path === file.path)} running={running} onMark={mark} onRemoveSent={removeSent} />}
            </div>
          )}
        </div>
      )}
      {sent.length > 0 && (
        <div className="changes-tray sent">
          <span role="status">
            <span className="sr-only">{summary}</span>
            <span aria-hidden className="tray-long">{summary}</span>
            <span aria-hidden className="tray-short">{summary.replace(/^.*?: /, "").replace(/(\d+) /g, "$1\u00a0")}</span>
          </span>
          <span className="spacer" />
          {fixedCount > 0 && <button className="btn" disabled={sending} onClick={clearFixed}>Clear fixed</button>}
          {openSent.length > 0 && !running && (
            <button className={`btn${comments.length ? "" : " primary"}`} disabled={sending} onClick={sendOpen}>
              {`Send ${openSent.length} open again`}
            </button>
          )}
        </div>
      )}
      {comments.length > 0 && (
        <div className="changes-tray">
          <span><b>{comments.length} comment{comments.length === 1 ? "" : "s"}</b> waiting</span>
          <span className="spacer" />
          <button className="btn" disabled={sending} onClick={() => setDiscarding(true)}>Discard all</button>
          <button className="btn primary" disabled={sending} onClick={send} aria-label={sending ? "Sending…" : `${sendLabel} ${who}`}>
            {sending ? "Sending…" : <>{sendLabel} <span className="tray-name">{who}</span></>}
          </button>
        </div>
      )}
      {discarding && (
        <ConfirmDialog title={comments.length === 1 ? "Discard 1 comment?" : `Discard ${comments.length} comments?`} confirmLabel="Discard"
          onCancel={() => setDiscarding(false)} onConfirm={() => { setComments([]); setDiscarding(false); }}>
          <p>What you wrote on the lines isn't sent yet and will be lost.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

/** "3 sent comments: 2 fixed, 1 open" (only the counts that aren't zero). */
export function sentSummary(total: number, fixed: number, open: number, waiting: number): string {
  const parts = [waiting && `${waiting} waiting for an answer`, fixed && `${fixed} fixed`, open && `${open} open`].filter(Boolean);
  return `${total} sent comment${total === 1 ? "" : "s"}${parts.length ? `: ${parts.join(", ")}` : ""}`;
}

const STATE_LABEL: Record<ShownState, string> = { waiting: "Waiting for an answer", fixed: "Fixed", open: "Open", unanswered: "No answer" };
const STATE_BADGE: Record<ShownState, string> = { waiting: "running", fixed: "ok", open: "blocked", unanswered: "blocked" };

type Editing = { line: number; code: string; id: string | null; text: string };

function isEditing(value: unknown): value is Editing {
  if (!value || typeof value !== "object") return false;
  const d = value as Partial<Editing>;
  return typeof d.line === "number" && Number.isSafeInteger(d.line) && d.line > 0 &&
    typeof d.code === "string" && typeof d.text === "string" && !!d.text.trim() &&
    (d.id === null || (typeof d.id === "string" && !!d.id));
}

// Read only this row's key on mount and when its editor gains or loses words.
// FileDiff persists the change before notifying the list.
function DraftMark({ storageKey, active }: { storageKey: string; active: boolean }) {
  const saved = useMemo(() => active || isEditing(loadSaved(browserStore(), storageKey)), [storageKey, active]);
  return saved ? <span className="changes-draft" role="img" aria-label="Comment not added yet" title="Comment not added yet"><PenIcon size={12} /></span> : null;
}

/** A changed file's name, its folder (if any) after it in grey, so a long path still shows the name. */
function FileLabel({ label, wrap }: { label: string; wrap?: boolean }) {
  const at = label.lastIndexOf("/");
  if (at < 0) return <span className="changes-file-name">{label}</span>;
  const dir = label.slice(0, at);
  return (
    <span className="changes-file-name">
      {label.slice(at + 1)} <span className="changes-file-dir">{wrap ? dir.split("/").map((part, i) => <Fragment key={i}>{i > 0 && <>/<wbr /></>}{part}</Fragment>) : dir}</span>
    </span>
  );
}

function FileHead({ path, file }: { path: string; file?: DiffFile }) {
  const old = file?.oldPath;
  const folder = (name: string) => name.slice(0, name.lastIndexOf("/") + 1);
  return (
    <div className="diff-file-head">
      <span className="diff-file-path" title={old ? `${old} → ${path}` : path}>
        <FileLabel label={path} wrap />
        {old && <span className="diff-file-was">was <FileLabel label={folder(old) === folder(path) ? baseName(old) : old} wrap /></span>}
      </span>
      {file && <><span className="diff-add">+{file.additions}</span><span className="diff-del">−{file.deletions}</span></>}
    </div>
  );
}

export function FileDiff({ file, onDraft, draftKey = null, narrow = false, comments, setComments, sent, running, onMark, onRemoveSent }: {
  file: DiffFile;
  onDraft?: (key: string | null) => void;
  draftKey?: string | null;
  /** Phone or side column: no old line numbers, a slim gutter, long lines wrap. */
  narrow?: boolean;
  comments: ReviewComment[];
  setComments: (fn: (prev: ReviewComment[]) => ReviewComment[]) => void;
  /** This file's sent comments, shown on the line whose code they were written on. */
  sent: ReviewComment[];
  running: boolean;
  onMark: (id: string, fixed: boolean) => void;
  onRemoveSent: (id: string) => void;
}) {
  const { who, Who } = useDeskName();
  const look = useLookOnly();
  const [editing, setEditing] = usePersistentState<Editing | null>(look ? null : draftKey, () => null, d => !d?.text.trim(), isEditing);
  const hasWords = !!editing?.text.trim();
  useEffect(() => { onDraft?.(hasWords ? draftKey : null); }, [hasWords, draftKey, onDraft]);
  const [focused, setFocused] = useState(false);
  const [asking, setAsking] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const focusNext = useRef(false);
  const focusEditor = () => {
    input.current?.scrollIntoView({ block: "nearest" });
    input.current?.focus();
  };
  // After the discard dialog has returned focus to its opener (possibly Cancel).
  useEffect(() => {
    if (focusNext.current) focusEditor();
    focusNext.current = false;
  }, [editing, asking]);
  const begin = (next: Editing) => {
    if (editing?.text.trim()) return focusEditor();
    focusNext.current = true;
    setEditing(next);
  };
  // Touch screens: the whole line is the tap target (a 40px "+" would widen the diff); the "+" stays for mouse and keys.
  const coarse = useMedia("(pointer: coarse)") && !look;
  const lines = useMemo(() => file.hunks.flatMap(h => h.lines), [file]);
  const digits = useMemo(() => lines.reduce((n, l) => Math.max(n, String(Math.max(l.old ?? 0, l.new ?? 0)).length), 4), [lines]);
  const anchors = useMemo(() => new Map([...sent, ...comments].map(c => [c.id, anchorLine(c, lines)])), [lines, sent, comments]);
  const original = comments.find(c => c.id === editing?.id);
  const atLine = useMemo(() => editing ? anchorLine(editing, lines) : null, [lines, editing?.code, editing?.line]);
  const line = atLine ?? editing?.line;
  const shownComments = comments.filter(c => c !== original);
  const orphans = shownComments.filter(c => anchors.get(c.id) == null);
  const sentOrphans = sent.filter(c => anchors.get(c.id) == null);
  const orphanDraft = editing && atLine === null;

  // A restored draft should be visible without opening the keyboard. Android
  // can resize the pane without firing a visual viewport keyboard event.
  useEffect(() => {
    const field = input.current;
    if (!field) return;
    const reveal = () => field.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const pane = field.closest(".changes-diff");
    if (!pane || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [line, orphanDraft]);

  const save = () => {
    if (!editing || !editing.text.trim() || !line) return;
    const { id, code, text } = editing;
    setComments(all => id && all.some(c => c.id === id)
      ? all.map(c => c.id === id ? { ...c, line, text } : c)
      : [...all, { id: commentId(), path: file.path, line, code, text }]);
    setEditing(null);
  };
  const remove = (id: string) => setComments((all) => all.filter((c) => c.id !== id));
  // After a comment is saved or cancelled from the keyboard, the line cursor is back on its line.
  const table = useRef<HTMLTableElement>(null);
  const backToLine = (line: number | undefined) => requestAnimationFrame(() => table.current?.querySelector<HTMLElement>(`.add-cmt[data-line="${line}"]`)?.focus());

  const close = () => {
    setAsking(false);
    setEditing(null);
    backToLine(line);
  };
  const cancel = () => {
    if (editing && editing.text !== (original?.text ?? "") && (original || editing.text.trim())) setAsking(true);
    else close();
  };
  useLayer(cancel, { active: !!editing && focused, escapeOnly: true });

  const editor = (
    <div className="cbox editing" onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
      <div className="cbox-who">Comment on line {line}</div>
      <textarea ref={input} value={editing?.text ?? ""} placeholder={`What should ${who} change on line ${line}?`} aria-label={`Comment on line ${line}`}
        onChange={(e) => editing && setEditing({ ...editing, text: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && editing?.text.trim()) { e.preventDefault(); save(); backToLine(line); }
        }} />
      <div className="cbox-acts">
        <button className="btn small" onClick={cancel}>Cancel</button>
        <button className="btn small primary" disabled={!editing?.text.trim()} onClick={save}>{original ? "Save" : "Add comment"}</button>
      </div>
    </div>
  );
  const shown = (c: ReviewComment) => (
    <div key={c.id} className="cbox">
      <div className="cbox-who">Your comment · line {anchors.get(c.id) ?? c.line}</div>
      <div className="cbox-text"><TicketText text={c.text} /></div>
      <div className="cbox-acts">
        <button className="btn small ghost" onClick={() => begin({ line: c.line, code: c.code, id: c.id, text: c.text })}>Edit</button>
        <button className="btn small ghost danger" onClick={() => remove(c.id)}>Delete</button>
      </div>
    </div>
  );

  const sentBox = (c: ReviewComment) => {
    const st = shownState(c, running);
    const at = anchors.get(c.id);
    return (
      <div key={c.id} className={`cbox sent st-${st}`}>
        <div className="cbox-who"><span className={`badge ${STATE_BADGE[st]}`}>{STATE_LABEL[st]}</span> Sent to {who} · line {at ?? c.line}</div>
        <div className="cbox-text"><TicketText text={c.text} /></div>
        {c.note && <div className="cbox-note"><span className="cbox-note-who">{Who}:</span> {c.note}</div>}
        <div className="cbox-acts">
          {st !== "waiting" && (
            <button className="btn small ghost" onClick={() => onMark(c.id, st !== "fixed")}>{st === "fixed" ? "Reopen" : "Mark fixed"}</button>
          )}
          <button className="btn small ghost danger" onClick={() => onRemoveSent(c.id)}>Remove</button>
        </div>
      </div>
    );
  };

  const row = (l: DiffLine, key: string) => {
    const here = l.new === null ? [] : shownComments.filter((c) => anchors.get(c.id) === l.new);
    const hereSent = l.new === null ? [] : sent.filter((c) => anchors.get(c.id) === l.new);
    const adding = editing && l.new !== null && atLine === l.new;
    return (
      <Fragment key={key}>
        <tr className={`dl dl-${l.type}`} onClick={coarse && l.new !== null ? () => {
          if (window.getSelection()?.toString()) return;
          begin({ line: l.new!, code: l.text, id: null, text: "" });
        } : undefined}>
          <td className="ln">{l.old ?? ""}</td>
          <td className="ln ln-new">
            {l.new ?? ""}
            {l.new !== null && !look && (
              <button className="add-cmt" data-line={l.new} aria-label={`Comment on line ${l.new}`} title="Add a comment (C or Enter) · ↑↓ other lines"
                onClick={(e) => {
                  e.stopPropagation();
                  begin({ line: l.new!, code: l.text, id: null, text: "" });
                }}>+</button>
            )}
          </td>
          <td className="code"><span className="sign">{l.type === "add" ? "+" : l.type === "del" ? "-" : " "}</span>{l.text}</td>
        </tr>
        {(here.length > 0 || hereSent.length > 0 || adding) && (
          <tr className="dl-cmt"><td colSpan={3}>{hereSent.map(sentBox)}{here.map(shown)}{adding && editor}</td></tr>
        )}
      </Fragment>
    );
  };

  return (
    <div className="diff-wide">
      <FileHead path={file.path} file={file} />
      {asking && createPortal(<DiscardDraft onCancel={() => { focusNext.current = true; setAsking(false); }} onConfirm={close} />, document.body)}
      {(orphans.length > 0 || sentOrphans.length > 0 || orphanDraft) && (
        <div className="diff-orphans">
          <div className="muted small">Comments on lines no longer in this diff:</div>
          {sentOrphans.map(sentBox)}
          {orphans.map(shown)}
          {orphanDraft && editor}
        </div>
      )}
      {file.holdsKeys ? (
        <div className="diff-note muted small">These lines are hidden: a file like this holds keys and passwords.</div>
      ) : file.binary || file.tooLarge ? (
        <div className="diff-note muted small">{file.binary ? "Binary file, not shown." : `Too large to show (${file.additions + file.deletions} changed lines).`}</div>
      ) : file.hunks.length === 0 ? (
        <div className="diff-note muted small">{file.status === "R" ? "Renamed without content changes." : "No content changes to show."}</div>
      ) : (
        <>
        {coarse && lines.some(l => l.new !== null) && <div className="diff-tap-hint muted small">Tap a line to comment on it.</div>}
        {/* Line cursor: Tab to a line's +, ↑↓ move between lines, C (or Enter) comments on it. */}
        <table className={`diff-table${narrow ? " narrow" : ""}`} ref={table} style={{ "--digits": digits } as React.CSSProperties} onKeyDown={(e) => {
          const at = e.target as HTMLElement;
          if (!at.classList.contains("add-cmt") || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const all = [...e.currentTarget.querySelectorAll<HTMLElement>(".add-cmt")];
            const to = all[stepIndex(all.length, all.indexOf(at), e.key === "ArrowDown" ? 1 : -1)];
            to?.focus();
            to?.scrollIntoView({ block: "nearest" });
          } else if (e.key === "c" || e.key === "C") {
            e.preventDefault();
            at.click();
          }
        }}>
          <tbody>
            {file.hunks.map((h, hi) => (
              <Fragment key={hi}>
                <tr className="dl dl-hunk"><td className="ln" /><td className="ln" /><td className="code">{h.header}</td></tr>
                {h.lines.map((l, li) => row(l, `${hi}:${li}`))}
              </Fragment>
            ))}
          </tbody>
        </table>
        </>
      )}
    </div>
  );
}
