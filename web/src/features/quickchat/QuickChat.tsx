import { useOwnerName } from "../../hooks/botNames";
import { accountBlock, type Unsent } from "./accountBlock";
import { findSent } from "../chat/findSent";
import { checkAnswer, SendRecovery, useSendRecovery } from "../chat/SendRecovery";
import { uploadTokens } from "../../lib/attachText";
import { Fragment, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { gapOf } from "../chat/chatFollow";
import { AskAbout } from "../chat/AskAbout";
import { JumpLatest } from "../chat/JumpLatest";
import { useChatFollow } from "../../hooks/useChatFollow";
import { ContextChip } from "../chat/ContextPanel";
import { ContextShare } from "../ticket/TicketMenu";
import { api, onReconnect, subscribe, type ChatTicketDraft, type FloatingAi, type Profile, type QuickChat, type RewindResult, type SessionEntry, type Ticket } from "../../lib/api";
import { ChatComposer } from "../chat/ChatComposer";
import { autoGrow, growRoom, onRoomChange } from "../../lib/autoGrow";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { chatDraftKey, restoreDraft, unassignedDraft } from "./chatDraft";
import { browserStore, save } from "../../lib/drafts";
import { FeatureChoice, useFeatureChoice } from "../board/FeatureChoice";
import { Modal } from "../../components/Modal";
import { enterSends, isTouch } from "../../lib/enterSends";
import { PenIcon, ChevronLeftIcon, ClockIcon, CloseIcon, InfoIcon, MaximizeIcon, MinusIcon, MoreIcon, PlusIcon, RestoreIcon, TicketIcon, TrashIcon } from "../../components/icons";
import { HeaderMenu } from "../../app/HeaderMenu";
import { afterBackSteps } from "../../app/backEntry";
import { useImagePaste } from "../../lib/imagePaste";
import { KeyHint } from "../../components/KeyHint";
import { isNewChatKey, isTyping, quickChatKey, stepChat } from "../../app/keynav";
import { isMac } from "../../lib/platform";
import { expired, handoff as handoffOf, liveView, repeats, saved, withHandoff, type Handoff } from "../../lib/liveReply";
import { handedOver, liveProgress, norm, type Pending } from "../../lib/pendingBubbles";
import { UndoBar, UndoneNote, UserMessage, undoFromRewind, undoFromState, type UndoInfo } from "../chat/MessageActions";
import { draftAfterUndo } from "../chat/messageText";
import { MoreSheet } from "../../app/PhoneNav";
import { ownLinks, restoredDraft, rewindOff } from "../ticket/rewindText";
import { fullTime, timeAgo } from "../../lib/time";
import { Select } from "../../components/Select";
import { toast } from "../../components/toast";
import { QuickReplies } from "../chat/QuickReplies";
import { quickReplies } from "../chat/quickReplyRules";
import { ToolRows } from "../chat/ToolRows";
import { KeysBox } from "../connections/KeysBox";
import { ConnectBox } from "../connections/ConnectBox";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { AiSwitch } from "./AiPick";
import { aiName, kindOfId } from "./floatingAis";
import { SideChatContext } from "../chat/sideChat";
import { ChatTeammate, ClaudeFace, ErrorTurn, ReplyActions, ReplyAnnouncer, StepsLine, TimeDivider, Turn, WorkingRow, useWorkingRing } from "../chat/ConvTurn";
import { AgentRows } from "../chat/AgentRow";
import { chatTimeline, type TurnLayout } from "../chat/chatTurns";
import { keepSame, laterCounts, MemoBlock } from "../chat/chatMemo";
import { useChatSimpler } from "../ticket/Simpler";
import { replyText, simplifiable } from "../ticket/simplifyText";
import { Markdown } from "../chat/Transcript";
import { TicketText } from "../../components/TicketText";
import { useNow } from "../../hooks/useNow";
import { usePersistentState } from "../../hooks/usePersistentState";

/**
 * The chat each board last had open with each teammate ("" = a new, empty one), so the window and the Ask tab reopen it.
 */
const SELECTED_KEY = "ckanban.chat.";
const selectedKey = (slug: string, ai: string) => SELECTED_KEY + slug + "|" + ai;
const readSelected = (slug: string, ai: string): string | null | undefined => {
  try {
    const v = localStorage.getItem(selectedKey(slug, ai));
    return v === null ? undefined : v || null;
  } catch {
    return undefined;
  }
};
export const writeSelected = (slug: string, ai: string, id: string | null) => {
  try {
    localStorage.setItem(selectedKey(slug, ai), id ?? "");
  } catch {}
};

const HANDOFF_RETRY_MS = 500;

/** What Retry under a failed reply sends. */
const RETRY = "That reply stopped with an error. Please try again.";

/**
 * Quick chats share a history dialog across the phone and the desktop floating window.
 * Each teammate has its own chats (`?ai=`); the same chats
 * show on both. Each runs on the daemon, so a reply keeps going when the window or page is closed. The caller remounts
 * it (key) when the teammate changes.
 */
export function QuickChatPane({ profile, phone, onOpenTicket, onBack, backLabel = "Back to the board", side, ai, ais, onSwitchAi, onChoose, big, onBig, onMinimise, switchRequest }: {
  profile: Profile;
  phone: boolean;
  onOpenTicket: (id: string) => void;
  /** Phone: the top bar's ‹, back to the board (the same history entry as the Back gesture, App.tsx). */
  onBack?: () => void;
  backLabel?: string;
  /** This side question only, in its ticket: `onBack` closes it. No switch to another chat or teammate. */
  side?: QuickChat;
  /** Permanent teammate chat target. */
  ai: string;
  /** Everyone who can float on this board (null while loading). */
  ais: FloatingAi[] | null;
  onSwitchAi: (id: string) => void;
  /** Opens the chooser of who floats. */
  onChoose: () => void;
  /** Computer: the window is the bigger size. */
  big?: boolean;
  onBig?: () => void;
  onMinimise?: () => void;
  /** Computer: opens the teammate switch when it changes. */
  switchRequest?: number;
}) {
  const slug = profile.slug;
  const saved = useSavedAvatars();
  const info = ais?.find((a) => a.id === ai) ?? null;
  const bot = info?.kind ?? kindOfId(ai);
  const name = info ? aiName(info, saved) : "Previous chat";
  const mate = useMemo(() => (ai.startsWith("teammate:") ? { handle: ai.slice("teammate:".length), name } : null), [ai, info?.teammate, name]);
  const [chats, setChats] = useState<QuickChat[] | null>(null);
  // An unassigned chat is a preview. It never joins this teammate’s history until PATCH succeeds.
  const [preview, setPreview] = useState<QuickChat | null>(null);
  const [selected, setSelected] = useState<string | null | undefined>(() => side ? side.id : readSelected(slug, ai));
  // Changes when the user picks a chat (not when a new chat gets its id), so the open thread keeps its state then.
  const [threadKey, setThreadKey] = useState(0);
  const [sheet, setSheet] = useState<"list" | "menu" | null>(null);
  /** When ⋯ > Context was last picked: opens the panel in the thread. */
  const [contextRequest, setContextRequest] = useState(0);
  const [renaming, setRenaming] = useState<QuickChat | null>(null);
  const [deleting, setDeleting] = useState<QuickChat | null>(null);
  const [review, setReview] = useState<QuickChat | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const load = useCallback(() => api.chats(slug, null, ai).then((p) => {
    setChats(p.chats);
    setNext(p.next);
  }).catch((e) => toast(`Couldn't load the chats: ${e.message}`, { tone: "error", quiet: true })), [slug, ai]);
  useEffect(() => {
    setChats(null);
    setNext(null);
    setSelected(side ? side.id : readSelected(slug, ai));
    setThreadKey((n) => n + 1);
    load();
    return onReconnect(load);
  }, [slug, ai]);
  useEffect(() => subscribe((e) => {
    if (e.type === "chat.updated" && e.profile === slug) {
      // A home chat stands on the Chat page only, as in the list the server gives.
      if (e.chat?.botId) return;
      setPreview(c => c?.id === e.id ? (e.chat?.face && !e.chat.goneTeammate ? null : e.chat ?? null) : c);
      setChats((cs) => {
        if (!cs) return cs;
        const rest = cs.filter((c) => c.id !== e.id);
        // Only this face's chats (one moved to another teammate leaves the list).
        return e.chat && e.chat.face === ai ? [e.chat, ...rest].sort(newestFirst) : rest;
      });
    } else if (e.type === "chat.activity" && e.profile === slug) {
      setChats((cs) => cs?.map((c) => (c.id === e.id ? { ...c, activity: e.activity } : c)) ?? cs);
    }
  }), [slug, ai]);

  // Not picked yet: the latest chat, unless it became a ticket (then a new one).
  const latest = chats?.[0];
  const currentId = preview?.id ?? (selected === undefined ? (latest && !latest.ticketId ? latest.id : null) : selected);
  const current = preview ?? (currentId ? chats?.find((c) => c.id === currentId) ?? null : null);
  const orphan = !!current && (current.face !== ai || !!current.goneTeammate || (!!ais && !info));
  // A picked chat that isn't in the pages loaded so far is fetched on its own; one that is gone (deleted elsewhere) or
  // is with someone else now: fall back to a new one.
  const fetching = useRef<string | null>(null);
  useEffect(() => {
    if (!chats || !currentId || current) return;
    let active = true;
    if (next === null && selected === undefined) return pick(null);
    if (fetching.current === currentId) return;
    fetching.current = currentId;
    api.chat1(slug, currentId).then((c) => {
      if (!active) return;
      if (!c.face || c.goneTeammate) return setPreview(c);
      if (c.face !== ai) return pick(null);
      setChats((cs) => (cs && !cs.some((x) => x.id === c.id) ? [...cs, c].sort(newestFirst) : cs));
    }).catch(() => { if (active) pick(null); });
    return () => { active = false; fetching.current = null; };
  }, [chats, currentId, current, next]);

  const pick = (id: string | null) => {
    setPreview(null);
    setSelected(id);
    if (!side) writeSelected(slug, ai, id);
    setThreadKey((n) => n + 1);
    setSheet(null);
  };

  const root = useRef<HTMLDivElement>(null);
  const focusAfter = useRef<"composer" | "row" | null>(null);
  useEffect(() => {
    const to = focusAfter.current;
    focusAfter.current = null;
    const el = root.current;
    if (!to || !el) return;
    const composer = to === "composer" ? el.querySelector<HTMLElement>(".composer textarea:not([disabled])") : null;
    // The row only takes the keyboard while the past chats list shows; otherwise the chat keeps it, so keys go on working.
    const row = composer ? null : el.querySelector<HTMLElement>(".qc-row.cur");
    const target = composer ?? row;
    target?.focus({ preventScroll: true });
    if (target && document.activeElement === target) {
      if (row) row.scrollIntoView({ block: "nearest" });
    } else el.focus({ preventScroll: true });
  }, [threadKey]);
  const newChat = () => {
    focusAfter.current = "composer";
    pick(null);
  };
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e: KeyboardEvent) => {
    const el = root.current;
    if (!el || e.defaultPrevented) return;
    if (isTyping(e)) return;
    const k = quickChatKey(e);
    if (!k) return;
    e.preventDefault();
    if (k === "compose") {
      el.querySelector<HTMLElement>(".composer textarea")?.focus();
      return;
    }
    if (k === "new") return newChat();
    const to = stepChat([null, ...(chats ?? []).map((c) => c.id)], currentId, k === "prev" ? -1 : 1);
    if (to === undefined) return;
    focusAfter.current = "row";
    pick(to);
  };
  useEffect(() => {
    const scope = root.current;
    if (phone || side || !scope) return;
    const on = (e: KeyboardEvent) => keys.current(e);
    scope.addEventListener("keydown", on);
    // ⌘⇧O: a new chat, even while typing.
    const onNew = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isNewChatKey(e)) return;
      e.preventDefault();
      newChat();
    };
    window.addEventListener("keydown", onNew);
    return () => {
      scope.removeEventListener("keydown", on);
      window.removeEventListener("keydown", onNew);
    };
  }, [phone]);

  // Pin an implicit New chat before chat.updated can make the new id the default, or once its composer is edited.
  const creating = () => {
    if (selected !== undefined) return;
    setSelected(null);
    writeSelected(slug, ai, null);
  };
  const created = (c: QuickChat, open: boolean) => {
    // A live update can arrive first and already have newer details.
    setChats((cs) => cs?.some((x) => x.id === c.id) ? cs : [c, ...(cs ?? [])].sort(newestFirst));
    if (!open) return;
    setSelected(c.id);
    writeSelected(slug, ai, c.id);
  };

  const history = () => setSheet("list");
  // The phone's message box has no ring, so its panel opens from here. A chat that became a ticket has no box to open it.
  const showsContext = phone && !!current && !orphan && !current.ticketId && bot === "claude";
  const actions = [
    { label: "Chat history", icon: <ClockIcon size={16} />, onSelect: history },
    ...(current && !orphan ? [
      current.ticketId
        ? { label: "Open ticket", icon: <TicketIcon size={16} />, onSelect: () => onOpenTicket(current.ticketId!) }
        : { label: "Make ticket", icon: <TicketIcon size={16} />, onSelect: () => {
          if (current.running || !current.started) return toast(current.running ? `Wait for ${name}'s reply to finish.` : `Send ${name} a message first.`);
          setReview(current);
        } },
      ...(showsContext ? [{ label: "Context", title: `How much ${name} is holding in mind`, icon: <InfoIcon size={16} />,
        badge: <ContextShare slug={slug} id={current.id} kind="chat" />, onSelect: () => setContextRequest(Date.now()) }] : []),
      { label: "Rename chat", icon: <PenIcon size={16} />, onSelect: () => setRenaming(current) },
      { label: "Delete chat", icon: <TrashIcon size={16} />, danger: true, onSelect: () => setDeleting(current) },
    ] : []),
  ];
  const nav = <>
    <AiSwitch ai={info} ais={ais} onSwitch={onSwitchAi} onChoose={onChoose} request={switchRequest} />
    <button className="qc-nav" onClick={history} aria-label="History" title="History" aria-haspopup="dialog"><ClockIcon size={16} aria-hidden /><span className={big ? "qc-nav-label" : "sr-only"}>History</span></button>
    <button className="qc-nav" onClick={newChat} aria-label="New chat" title={`New chat (${isMac ? "⌘⇧O" : "Ctrl+Shift+O"})`}>
      <PlusIcon size={16} aria-hidden /><span className={big ? "qc-nav-label" : "sr-only"}>New</span>
    </button>
  </>;
  const topic = <button className="qc-title-btn" onClick={history} aria-haspopup="dialog" title="Show chat history">
    {current?.side ? <>
      <span className="qc-title">Side question</span>
      <span className="qc-side-of">{current.side.title}</span>
    </> : <span className="qc-title" data-preview={current?.titlePreview}>{current?.title ?? "New chat"}</span>}
  </button>;
  const thread = (
    <ChatThread available={!!info && !!mate && !orphan && (!currentId || !!current)} targets={ais ?? []} onMissing={c => setPreview({ ...c, goneTeammate: name })}
      onAssigned={c => {
        writeSelected(slug, c.face, c.id);
        if (c.face !== ai) return onSwitchAi(c.face);
        setChats(cs => [c, ...(cs ?? []).filter(x => x.id !== c.id)]);
        pick(c.id);
      }} key={`${slug}:${ai}:${threadKey}`} slug={slug} ai={ai} claudeAi={!orphan && bot === "claude"} name={orphan ? "Earlier reply" : name} chat={current} phone={phone} contextRequest={contextRequest} onCreating={creating} onCreated={created}
      onForked={(c) => {
        setChats((cs) => [c, ...(cs ?? []).filter((x) => x.id !== c.id)]);
        pick(c.id);
      }} onOpenTicket={onOpenTicket} onNew={() => pick(null)} />
  );
  const dialogs = (
    <>
      {sheet === "list" && <ChatListSheet slug={slug} ai={ai} name={name} currentId={currentId}
        onPick={(c) => {
          if (!c.face || c.goneTeammate) {
            setPreview(c);
            setThreadKey(n => n + 1);
            setSheet(null);
            return;
          }
          // Keep the first page for keyboard shortcuts plus the selected older chat.
          setChats(cs => cs?.some(x => x.id === c.id) ? cs : [...(cs ?? []).slice(0, 50), c].sort(newestFirst));
          pick(c.id);
        }} onClose={() => setSheet(null)} />}
      {review && <MakeTicketDialog slug={slug} name={name} chat={review} onClose={() => setReview(null)}
        onMade={({ chat, ticket }) => {
          setReview(null);
          setChats((cs) => cs?.map((x) => x.id === chat.id ? chat : x) ?? cs);
          toast("Ticket made in Backlog. The conversation continues there.", { tone: "ok" });
          pick(null);
          afterBackSteps(() => onOpenTicket(ticket.id));
        }} />}
      {renaming && <RenameDialog chat={renaming} onClose={() => setRenaming(null)}
        onSave={async (title) => {
          const c = await api.chatRename(slug, renaming.id, title);
          setChats((cs) => cs?.map((x) => (x.id === c.id ? c : x)) ?? cs);
          setRenaming(null);
        }} />}
      {deleting && (
        <ConfirmDialog title="Delete this chat?" confirmLabel="Delete" busyLabel="Deleting…" onCancel={() => setDeleting(null)}
          onConfirm={async () => {
            await api.chatDelete(slug, deleting.id);
            setChats((cs) => cs?.filter((x) => x.id !== deleting.id) ?? cs);
            if (deleting.id === currentId) pick(null);
            setDeleting(null);
          }}>
          <p>Removes <b className="qc-target">{deleting.title}</b> from this board's chats.{deleting.running ? ` ${name}'s reply stops.` : ""}{deleting.ticketId ? " The ticket made from it stays." : ""}</p>
        </ConfirmDialog>
      )}
    </>
  );

  if (side) {
    return (
      <ChatTeammate.Provider value={orphan ? null : mate}>
        <div className={`qc ${phone ? "qc-phone" : "qc-float"} qc-side`} ref={root} tabIndex={-1}>
          <div className="qc-side-head">
            <button className="icon-btn pp-btn qc-side-back" onClick={onBack} aria-label="Back to the ticket" title="Back to the ticket"><ChevronLeftIcon size={20} /></button>
            <div className="qc-side-title"><h3 className="qc-title">Side question</h3><span className="qc-side-of">The ticket doesn’t see this</span></div>
            <button className="icon-btn qc-side-close" onClick={onBack} aria-label="Close side question" title="Close (Esc)"><CloseIcon size={16} /></button>
          </div>
          <div className="qc-float-body">{thread}</div>
          {dialogs}
        </div>
      </ChatTeammate.Provider>
    );
  }

  if (phone) {
    // New chat is the round + in the top bar and Make ticket the bar above the message box, so ⋯ keeps the rest.
    return (
      <ChatTeammate.Provider value={orphan ? null : mate}>
        <div className="qc qc-phone">
          <div className="qc-head">
            <button className="icon-btn pp-btn" onClick={onBack} aria-label={backLabel} title={backLabel}><ChevronLeftIcon size={20} /></button>
            {nav}
            <button className="icon-btn pp-btn" onClick={() => setSheet("menu")} aria-label="Chat actions"><MoreIcon size={20} /></button>
          </div>
          {topic}
          {thread}
          {sheet === "menu" && <MoreSheet label="Chat actions" items={actions} onClose={() => setSheet(null)} />}
          {dialogs}
        </div>
      </ChatTeammate.Provider>
    );
  }

  // The computer's floating window: the teammate (a click switches it), History, New chat, ⋯, bigger, minimise.
  return (
    <ChatTeammate.Provider value={orphan ? null : mate}>
      <div className="qc qc-float" ref={root} tabIndex={-1}>
        <div className="qc-float-head">
          {nav}
          <HeaderMenu label="Chat actions" theme={false} items={actions} />
          <button className="icon-btn qc-hbtn" onClick={onBig} aria-pressed={!!big} aria-label={big ? "Smaller window" : "Bigger window"} title={big ? "Smaller window" : "Bigger window"}>
            {big ? <RestoreIcon size={16} /> : <MaximizeIcon size={16} />}
          </button>
          <button className="icon-btn qc-hbtn" onClick={onMinimise} aria-label="Minimise" title={`Minimise (Esc). ${name}'s reply keeps going.`}>
            <MinusIcon size={16} />
          </button>
        </div>
        {topic}
        <div className="qc-float-body">{thread}</div>
        {dialogs}
      </div>
    </ChatTeammate.Provider>
  );
}


type Converted = Awaited<ReturnType<typeof api.chatTicket>>;

function MakeTicketDialog({ slug, chat, name, onClose, onMade }: {
  slug: string; chat: QuickChat; name: string; onClose: () => void; onMade: (r: Converted) => void;
}) {
  const [draft, setDraft] = useState<ChatTicketDraft | null>(null);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const load = async () => {
      const [fields, board] = await Promise.all([api.chatTicketDraft(slug, chat.id, signal), api.boardTickets(slug)]);
      if (!signal.aborted) {
        setTickets(board.tickets);
        setDraft(fields);
      }
    };
    const timer = window.setTimeout(() => load().catch(e => { if (!signal.aborted) setError(e.message); }), 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [slug, chat.id, attempt]);

  const fc = useFeatureChoice(tickets, draft?.title ?? "", draft?.description ?? "");
  const ready = draft?.title.trim() && draft.description.trim() && (fc.choice !== "other" || !!fc.partOf);
  const confirm = async () => {
    if (!draft || !ready || busy) return;
    setBusy(true);
    setError("");
    try {
      onMade(await api.chatTicket(slug, chat.id, fc.partOf, { ...draft, title: draft.title.trim(), description: draft.description.trim() }));
    } catch (e: any) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <Modal title={`Ticket draft by ${name}`} onClose={() => { if (!busy) onClose(); }} focusDialog>
      <div className="form">
        {draft ? <>
          <label>Title<input value={draft.title} disabled={busy} onChange={e => setDraft({ ...draft, title: e.target.value })} /></label>
          <label>Description<textarea rows={7} value={draft.description} disabled={busy} onChange={e => setDraft({ ...draft, description: e.target.value })} /></label>
          <FeatureChoice state={fc} />
          <p className="muted small">The ticket goes to Backlog and continues this conversation.</p>
        </> : !error && <p role="status"><span className="spinner" /> {name} is drafting your ticket…</p>}
        {error && <p role="alert">{error}</p>}
        <div className="form-actions">
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          {draft ? <button className="btn primary" disabled={busy || !ready} onClick={confirm}>{busy ? "Making ticket…" : "Make ticket"}</button>
            : error && <button className="btn primary" onClick={() => { setError(""); setAttempt(n => n + 1); }}>Try again</button>}
        </div>
      </div>
    </Modal>
  );
}

/** The daemon's order: last message first, then created, then id. */
const newestFirst = (a: QuickChat, b: QuickChat) =>
  b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

function ChatListSheet({ slug, ai, name, currentId, onPick, onClose }: {
  slug: string; ai: string; name: string; currentId: string | null; onPick: (chat: QuickChat) => void; onClose: () => void;
}) {
  useNow();
  const [unassigned, setUnassigned] = useState(false);
  const [query, setQuery] = useState("");
  const [revision, refresh] = useState(0);
  useEffect(() => subscribe(e => {
    if (e.type === "chat.updated" && e.profile === slug && (unassigned || !e.chat || e.chat.face === ai)) refresh(n => n + 1);
  }), [slug, ai, unassigned]);
  useEffect(() => onReconnect(() => refresh(n => n + 1)), []);
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<Awaited<ReturnType<typeof api.chats>> | null>(null);
  const [error, setError] = useState("");
  useEffect(() => setPage(null), [slug, ai, query, cursors, unassigned]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    const timer = window.setTimeout(() => {
      api.chats(slug, cursors.at(-1) ?? null, unassigned ? undefined : ai, query.trim(), signal)
        .then(p => { if (!signal.aborted) setPage(unassigned ? { ...p, chats: p.chats.filter(c => !c.face || c.goneTeammate) } : p); })
        .catch(e => { if (!signal.aborted) setError(e.message); });
    }, query && !cursors.length ? 200 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [slug, ai, query, cursors, revision, unassigned]);
  return (
    <Modal title={unassigned ? "Chats without a teammate" : `Chats with ${name}`} onClose={onClose} className="qc-sheet" focusDialog>
      <div className="qc-sheet-body">
        <input type="search" placeholder="Find a chat" aria-label="Find a chat" value={query}
          onChange={e => { setQuery(e.target.value); setCursors([]); }} />
        {!!cursors.length && <button className="btn" onClick={() => setCursors(cursors.slice(0, -1))}>Newer chats</button>}
        {error ? <p role="alert">{error} <button className="btn" onClick={() => setCursors([...cursors])}>Retry</button></p>
          : !page ? <p role="status">Loading…</p>
          : !page.chats.length && <p role="status">{page.next ? "No matches on this page." : "No chats found."}</p>}
        {page?.chats.map(c => (
          <button key={c.id} className={`qc-row${c.id === currentId ? " cur" : ""}`} onClick={() => onPick(c)} aria-current={c.id === currentId}>
            <span className="qc-row-title">{!unassigned && c.running && <ClaudeFace mood="working" size={24} />}<span className="qc-row-name" data-preview={c.titlePreview}>{c.title}</span></span>
            <span className="qc-row-meta">
              {c.id === currentId && <strong>Current</strong>}
              <time dateTime={c.updatedAt} title={fullTime(c.updatedAt)}>{timeAgo(c.updatedAt)}</time>
              {c.side && <span className="qc-tag quiet">side question</span>}
              {c.goneTeammate && <span className="qc-tag quiet">with {c.goneTeammate}</span>}
              {c.ticketId && <span className="qc-tag">made ticket</span>}
              {c.error && !c.running && <span className={`qc-tag ${c.accountBlock ? "quiet" : "err"}`}>{c.accountBlock ? "waiting" : "failed"}</span>}
            </span>
          </button>
        ))}
        {page?.next && <button className="btn" onClick={() => setCursors([...cursors, page.next!])}>Older chats</button>}
        <button className="link-btn qc-other-list" onClick={() => { setUnassigned(!unassigned); setCursors([]); }}>
          {unassigned ? "Chats with " + name : "Chats without a teammate"}
        </button>
      </div>
    </Modal>
  );
}

function RenameDialog({ chat, onSave, onClose }: { chat: QuickChat; onSave: (title: string) => Promise<void>; onClose: () => void }) {
  const [title, setTitle] = useState(chat.renamed ? chat.title : "");
  return (
    <ConfirmDialog title="Rename chat" confirmLabel="Save" busyLabel="Saving…" tone="primary" onCancel={onClose} onConfirm={() => onSave(title)}>
      <input autoFocus value={title} maxLength={80} placeholder={chat.title} aria-label="Chat name"
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onSave(title).catch((err) => toast(`Couldn't rename: ${err.message}`, { tone: "error" }));
          }
        }} />
      <p className="muted small">Leave it empty to name it after the first message.</p>
    </ConfirmDialog>
  );
}

/** A run of tool calls folded into one line, or one message. */
type Block = { kind: "entry"; e: SessionEntry; index: number } | { kind: "agents"; items: SessionEntry[] } | { kind: "tools"; items: SessionEntry[] };

/** showBox: this entry's key or Connect box is shown (see `showBox` in the view); box entries have no text. */
function group(entries: SessionEntry[], showBox: (e: SessionEntry) => boolean): Block[] {
  const out: Block[] = [];
  entries.forEach((e, index) => {
    if (e.kind === "tool" || e.kind === "agent" || e.kind === "workflow") {
      const prev = out.at(-1);
      const kind = e.kind === "agent" && e.agent ? "agents" : "tools";
      if (prev?.kind === kind && prev.items[0].chatFace === e.chatFace) prev.items.push(e);
      else out.push({ kind, items: [e] });
    } else if (e.text || e.kind === "board" || showBox(e)) out.push({ kind: "entry", e, index });
  });
  return out;
}

const delivered = (entries: SessionEntry[], text: string) => entries.some((e) => e.role === "user" && norm(e.text) === norm(text));

type ConversationPage = { entries: SessionEntry[]; start: number };

function mergeTail(prev: ConversationPage | null, r: ConversationPage): ConversationPage {
  if (!prev) return { entries: r.entries, start: r.start };
  // Unchanged entries keep the objects on screen (their blocks aren't drawn again); no change keeps the page.
  if (r.start <= prev.start) {
    const entries = keepSame(prev.entries, r.entries);
    return entries === prev.entries && r.start === prev.start ? prev : { entries, start: r.start };
  }
  const idx = prev.entries.findIndex((e) => e.uuid === r.entries[0]?.uuid);
  if (idx < 0) return { entries: r.entries, start: r.start };
  const tail = prev.entries.slice(idx);
  const fresh = keepSame(tail, r.entries);
  return fresh === tail ? prev : { entries: [...prev.entries.slice(0, idx), ...fresh], start: prev.start };
}

/** One chat's conversation and message box (chat null: a new chat, made by its first message). */
function ChatThread({ available, targets, onAssigned, onMissing, slug, ai, claudeAi, name, chat, phone, contextRequest, onCreating, onCreated, onForked, onOpenTicket, onNew }: {
  slug: string;
  available: boolean;
  targets: FloatingAi[];
  onAssigned: (chat: QuickChat) => void;
  onMissing: (chat: QuickChat) => void;
  /** Who a new chat is with (a face id). */
  ai: string;
  /** It runs on Claude (which has the Context chip). */
  claudeAi: boolean;
  /** Its plain name ("Claude", "QA lead"). */
  name: string;
  chat: QuickChat | null;
  phone: boolean;
  contextRequest: number;
  onCreating: () => void;
  onCreated: (c: QuickChat, open: boolean) => void;
  /** Fork from here made this chat: open it. */
  onForked: (c: QuickChat) => void;
  onOpenTicket: (id: string) => void;
  onNew: () => void;
}) {
  const id = chat?.id ?? null;
  const claude = name;
  const sideChats = useContext(SideChatContext);
  const sideOf = chat?.side?.ticketId;
  // The next recipient can change while an earlier teammate is still replying.
  const speakers = useMemo(() => new Map(targets.filter(t => t.id.startsWith("teammate:"))
    .map(t => [t.id, { handle: t.id.slice("teammate:".length), name: t.name }])), [targets]);
  const names = useOwnerName();
  /** Who wrote a reply: one of the team, or a deleted teammate under its old name. */
  const speakerOf = (face?: string | null) => {
    const id = face?.startsWith("teammate:") ? face.slice("teammate:".length) : "", gone = names.deleted?.(id);
    return speakers.get(face ?? "") ?? (gone === undefined ? null : { handle: id, name: gone });
  };
  const [target, setTarget] = useState(ai);
  const choice = targets.find(t => t.id === target && t.id.startsWith("teammate:"));
  const [assigning, setAssigning] = useState(false);
  const assign = async () => {
    if (!chat || !id || !choice || assigning) return;
    setAssigning(true);
    try {
      const updated = await api.chatOwner(slug, id, choice.id, chat.face);
      if (updated.face !== choice.id || updated.goneTeammate) throw new Error("Choose an available teammate.");
      onAssigned(updated);
    } catch (e) {
      toast((e as Error).message, { tone: "error" });
    } finally {
      setAssigning(false);
    }
  };
  // It rests or is signed out: the board's words, with until when.
  const [sendBlock, setBlock] = useState<Unsent | null>(null);
  // The same saved on the chat (a limit in the middle of a reply, a box answer's reply, a queued message): shown until
  // the next message, with what would go on.
  const keptBlock: Unsent | null = chat?.accountBlock && !chat.running ? { text: chat.accountBlock.unsent, info: chat.accountBlock } : null;
  const block = sendBlock ?? keptBlock;
  const [page, setPage] = useState<ConversationPage | null>(null);
  // Reads can finish in either order before React commits the previous page.
  const currentPage = useRef(page);
  const [tailFailed, setTailFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const retryPending = useRef(false);
  const earlierSeq = useRef(0);
  const earlierPending = useRef(false);
  const [earlier, setEarlier] = useState<"idle" | "loading" | "failed">("idle");
  const showPage = useCallback((next: typeof page) => {
    const prev = currentPage.current;
    if (!next || next.start !== prev?.start || next.entries[0]?.uuid !== prev.entries[0]?.uuid) {
      ++earlierSeq.current;
      earlierPending.current = false;
      setEarlier("idle");
    }
    currentPage.current = next;
    setPage(next);
  }, []);
  const [pending, setPending] = useState<Pending[]>([]);
  const [stream, setStream] = useState<{ text: string; chatFace?: string }>({ text: "" });
  const live = stream.text;
  const liveFace = chat?.runningFace ?? stream.chatFace ?? "";
  const liveSpeaker = speakerOf(liveFace);
  const liveRef = useRef(stream);
  liveRef.current = stream;
  const [handoff, setHandoff] = useState<(Handoff & { chatFace?: string })[]>([]);
  const entriesRef = useRef<SessionEntry[]>([]);
  const uploadKey = chatDraftKey(slug, id, ai);
  // Old chat drafts are plain strings with no known recipient. New chat
  // strings already carry their recipient in the key.
  type Draft = string | { typed: string; face: string };
  const [storedDraft, setSaved] = usePersistentState<Draft>(uploadKey, () => "",
    v => !(typeof v === "string" ? v : v.typed).trim(),
    v => typeof v === "string" || (typeof v?.typed === "string" && typeof v.face === "string"));
  const draft = typeof storedDraft === "string" ? storedDraft : storedDraft.typed;
  const recipient = typeof storedDraft === "string" ? (id && storedDraft ? "" : ai) : storedDraft.face;
  const setDraft = (next: string | ((prev: string) => string)) => setSaved(prev => {
    const before = typeof prev === "string" ? prev : prev.typed;
    const typed = typeof next === "function" ? next(before) : next;
    if (!id || !typed) return typed;
    return { typed, face: !before ? ai : typeof prev === "string" ? "" : prev.face };
  });
  const [unassigned, setUnassigned] = useState(() => id ? null : unassignedDraft(browserStore(), slug));
  const composer = useRef<HTMLTextAreaElement>(null);
  const images = useImagePaste(setDraft, "inline", { key: uploadKey, text: draft, target: composer });
  // Typing or attaching in New pins it, so a chat history that loads late doesn't swap the latest chat in under the user.
  const startDraft = useRef(draft);
  useEffect(() => {
    if (!id && draft !== startDraft.current) onCreating();
  }, [draft]);
  const scroller = useRef<HTMLDivElement>(null);
  const keepOffset = useRef<number | null>(null);
  const [jump, setJump] = useState<{ fresh: boolean } | null>(null);
  // Follow layout changes, but a growing message box changes the gap too. Only message data can mark it fresh.
  const { stickToBottom, lastGap, pressing, noteScroll } = useChatFollow(scroller, () => {});
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const running = !!chat?.running;
  const endedAt = useRef<number | null>(running ? null : Date.now());
  const tailSeq = useRef(0);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const simpler = useChatSimpler(slug, id, name);
  // When the current reply started: a message added while Claude works doesn't restart the working row's clock.
  const [replyStartedAt, setReplyStartedAt] = useState<string | null>(running ? chat?.updatedAt ?? null : null);
  useEffect(() => setReplyStartedAt(running ? (s) => s ?? new Date().toISOString() : null), [running]);
  // Relative times on the messages: redrawn on this tick when their text changes (MemoBlock deps).
  useNow();
  // The last rewind while it can be undone (the Undo bar), and what the last Undo did.
  const [undo, setUndo] = useState<UndoInfo | null>(null);
  const [undone, setUndone] = useState<string | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  useEffect(() => {
    if (!id || running) return;
    let live = true;
    api.chatRewindUndoState(slug, id).then((s) => live && setUndo((u) => u ?? undoFromState(s)), () => {});
    return () => {
      live = false;
    };
  }, [slug, id]);
  useEffect(() => {
    if (!running) return;
    setUndo(null);
    setUndone(null);
  }, [running]);

  const loadTail = useCallback(async () => {
    if (!id) return null;
    const seq = ++tailSeq.current;
    let r;
    try {
      r = await api.chatConversation(slug, id);
    } catch {
      if (seq === tailSeq.current) setTailFailed(true);
      return null;
    } finally {
      if (seq === tailSeq.current) {
        retryPending.current = false;
        setRetrying(false);
      }
    }
    if (seq !== tailSeq.current) return null;
    setTailFailed(false);
    showPage(mergeTail(currentPage.current, r));
    return r.entries;
  }, [slug, id, showPage]);
  const resetHistory = useCallback(() => {
    showPage(id ? null : { entries: [], start: 0 });
    setTailFailed(false);
    retryPending.current = false;
    setRetrying(false);
    void loadTail();
  }, [id, showPage, loadTail]);
  useLayoutEffect(() => {
    resetHistory();
    return () => {
      ++tailSeq.current;
      ++earlierSeq.current;
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = null;
    };
  }, [resetHistory]);
  useEffect(() => (id ? onReconnect(() => void loadTail()) : undefined), [id, loadTail]);
  useLayoutEffect(() => {
    const grow = () => autoGrow(composer.current, 8, growRoom(composer.current, phone));
    grow();
    return onRoomChange(grow);
  }, [draft, phone]);

  useEffect(() => subscribe((e) => {
    if (!id || (e.type !== "chat.draft" && e.type !== "chat.activity" && e.type !== "chat.updated") || e.profile !== slug || e.id !== id) return;
    if (e.type === "chat.draft") {
      if (e.text) return setStream(e);
      const finished = e.final || liveRef.current.text;
      if (finished) {
        const h = { ...handoffOf(finished, entriesRef.current.length), chatFace: e.chatFace };
        setHandoff(hs => withHandoff(hs, h));
      }
      setStream({ text: "" });
      void loadTail();
      return;
    }
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      void loadTail();
    }, 500);
  }), [slug, id, loadTail]);

  const wasRunning = useRef(running);
  // The reply ended: pick up the saved copy; a message Claude never read (Stop) can't arrive any more.
  useEffect(() => {
    const ended = wasRunning.current && !running;
    wasRunning.current = running;
    endedAt.current = running ? null : Date.now();
    if (running) return;
    setStopping(false);
    if (liveRef.current.text) {
      const h = { ...handoffOf(liveRef.current.text, entriesRef.current.length), chatFace: liveRef.current.chatFace };
      setHandoff((hs) => withHandoff(hs, h));
      setStream({ text: "" });
    }
    if (!id || !ended) return;
    loadTail().then((tail) => {
      if (tail) setPending((ps) => ps.filter((p) => !delivered(tail, p.text) && !p.steer));
    }).catch(() => {});
  }, [running]);

  const entries = page?.entries ?? [];
  entriesRef.current = entries;
  const latestEntry = entries.at(-1);
  const end = (page?.start ?? 0) + entries.length;
  const previous = useRef({ end, latestEntry, live });
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { end, latestEntry, live };
    const arrived = end > before.end || (end === before.end && latestEntry &&
      (latestEntry.uuid !== before.latestEntry?.uuid || latestEntry.text !== before.latestEntry?.text));
    if (!stickToBottom.current && (arrived || (live && live !== before.live))) {
      setJump({ fresh: true });
    }
  }, [end, latestEntry, live]);
  const waitingHandoff = useMemo(() => handoff.filter((h) => !saved(entries, h)), [handoff, entries]);
  useEffect(() => {
    if (waitingHandoff.length !== handoff.length) setHandoff(waitingHandoff);
  }, [waitingHandoff, handoff]);
  const handingOff = handoff.length > 0;
  useEffect(() => {
    if (!handingOff) return;
    const timer = setInterval(() => {
      const now = Date.now();
      setHandoff((hs) => (hs.some((h) => expired(h, now, endedAt.current)) ? hs.filter((h) => !expired(h, now, endedAt.current)) : hs));
      void loadTail();
    }, HANDOFF_RETRY_MS);
    return () => clearInterval(timer);
  }, [handingOff, loadTail]);
  useEffect(() => {
    if (pending.some((p) => delivered(entries, p.text))) setPending((ps) => ps.filter((p) => !delivered(entries, p.text)));
  }, [entries, pending]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (keepOffset.current !== null) {
      el.scrollTop = el.scrollHeight - keepOffset.current;
      keepOffset.current = null;
    } else if (stickToBottom.current && !pressing.current) el.scrollTop = el.scrollHeight;
    lastGap.current = gapOf(el);
  }, [page, pending, running, live, waitingHandoff]);

  // The banner resizes the log without adding a message.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && !stickToBottom.current) lastGap.current = gapOf(el);
  }, [tailFailed]);

  const toBottom = () => {
    const el = scroller.current;
    if (!el) return;
    stickToBottom.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    setJump(null);
  };

  const recovery = useSendRecovery(uploadKey, draft, !!id);
  const [redirect, setRedirect] = useState<{ given?: string; retry?: typeof recovery.failure; text: string; tapped?: string } | null>(null);
  const sendingNow = useRef(false);
  /** Sends the draft, or `given` (Retry, a tapped reply) without touching the draft. `tapped`: the face whose answer the reply stands under. */
  const send = async (given?: string, retry?: typeof recovery.failure, confirmed = false, tapped?: string) => {
    if (!available || chat?.goneTeammate) return;
    const text = (given ?? draft).trim();
    if (!text || uploadTokens(text).length || sending || (tapped === undefined && (images.uploading || images.interrupted))) return;
    if (sendingNow.current || stopping) return;
    // Failed replies and server-held messages may predate a handoff.
    // An unknown original recipient also needs an explicit choice.
    const expected = retry?.mode.expectedFace ?? (given === undefined ? recipient : tapped ?? "");
    if (id && expected !== ai && !confirmed) {
      setRedirect({ given, retry, text, tapped });
      return;
    }
    const origin = { ...(retry?.mode ?? { restartEligible: given === undefined }), ...(id && { expectedFace: ai }) };
    const attempt = given === undefined || tapped !== undefined || retry ? recovery.start(text, origin, retry) : undefined;
    if (retry && !attempt) return;
    sendingNow.current = true;
    if (!id) onCreating();
    images.clearError();
    stickToBottom.current = true;
    // The board's own "carry on" message (a kept block's) never shows as the user's.
    if (!text.includes('hidden="resume"')) setPending((ps) => [...ps, { text, steer: running }]);
    if (given === undefined) setDraft("");
    setUndo(null);
    setUndone(null);
    setSending(true);
    setBlock(null);
    try {
      const c: QuickChat & { sentBefore?: string } = id ? await api.chatSend(slug, id, text, { ...origin, requestId: attempt?.requestId, signal: attempt?.signal }) : await api.newChat(slug, text, ai, origin);
      checkAnswer(c);
      if (id && attempt && c.sentBefore) {
        setPending((ps) => ps.filter((p) => p.text !== text));
        await attempt.repeated(c.accountBlock?.unsent === text ? Promise.resolve("in")
          : findSent(text, c.sentBefore, (before) => api.chatConversation(slug, id, before))
            // Working or with messages waiting (their words aren't in the answer), it may still be on its way.
            .then((found) => found === "removed" && (c.running || c.waiting) ? "later" : found));
        return;
      }
      attempt?.success();
      // The board took it: once the run goes, the AI has it (no more "Sending…", see handedOver).
      setPending((ps) => ps.map((p) => p.text === text && !p.sent ? { ...p, sent: true } : p));
      if (!id) {
        // Picking even the same New chat remounts ChatThread and clears its old ref.
        const open = !!composer.current && draftRef.current === "";
        attempt?.made(chatDraftKey(slug, c.id, ai), ai);
        onCreated(c, open);
        if (!open) setPending((ps) => ps.filter((p) => p.text !== text));
      }
    } catch (e: any) {
      setPending((ps) => ps.filter((p) => p.text !== text));
      if (chat && e.status === 409 && e.body?.code === "owner-missing") {
        onMissing(chat);
      }
      const b = accountBlock(e);
      // A tapped reply isn't in the box: its button comes back under the answer.
      if (attempt && !attempt.fail(b ? { status: e.status, message: b.error, body: e.body } : e, given === undefined ? () => setSaved(storedDraft) : undefined)) return;
      setBlock({ text, info: b ?? { error: e.message } });
    } finally {
      sendingNow.current = false;
      setSending(false);
      // On a touch screen this would open the keyboard again. In a narrow window a tapped reply leaves the cursor alone too.
      if (document.activeElement === document.body && !isTouch() && !(phone && tapped !== undefined)) composer.current?.focus();
    }
  };

  const stop = () => {
    if (!id) return;
    setStopping(true);
    api.chatStop(slug, id).catch((e) => {
      setStopping(false);
      toast(e.message, { tone: "error" });
    });
  };

  const loadEarlier = async () => {
    if (!id || !page?.start || earlierPending.current || currentPage.current !== page) return;
    const seq = ++earlierSeq.current;
    earlierPending.current = true;
    setEarlier("loading");
    try {
      const r = await api.chatConversation(slug, id, page.start);
      const current = currentPage.current;
      if (seq !== earlierSeq.current || !current) return;
      keepOffset.current = scroller.current ? scroller.current.scrollHeight - scroller.current.scrollTop : null;
      showPage({ entries: [...r.entries, ...current.entries], start: r.start });
      setEarlier("idle");
    } catch {
      if (seq === earlierSeq.current) setEarlier("failed");
    } finally {
      if (seq === earlierSeq.current) earlierPending.current = false;
    }
  };

  // Fork from here, Rewind and Undo rewind wait while Claude replies or a message waits for the board.
  const actionsOff = rewindOff(running, chat?.waiting ?? 0);
  const rewound = (r: RewindResult) => {
    const before = draftRef.current;
    const filled = restoredDraft(r.text, before);
    setDraft(filled);
    setUndone(null);
    setUndo(r.undo ? undoFromRewind(r, filled, before) : null);
    stickToBottom.current = true;
    resetHistory();
    composer.current?.focus();
  };
  const undoRewound = (_r: unknown, line: string) => {
    const d = undo?.draft;
    if (d) setDraft((cur) => draftAfterUndo(cur, d.filled, d.before));
    setUndo(null);
    setUndone(line);
    stickToBottom.current = true;
    resetHistory();
  };
  // Fork from here: a new chat that ends before the message, with the message in its box.
  const forkFrom = async (uuid: string) => {
    const r = await api.chatFork(slug, id!, uuid);
    save(browserStore(), chatDraftKey(slug, r.id, ai), { typed: ownLinks(r.text), face: ai });
    onForked(r.chat);
    return `Forked into "${r.chat.title}". It is open now.`;
  };

  // Message blocks are drawn again only when what they show changes (MemoBlock): the callbacks they hand out read the
  // latest ones through this ref.
  /** Hold on a suggested reply: its words in the box, meant for the teammate whose answer it stands under. */
  const editReply = (typed: string, face: string) => {
    setSaved(id ? { typed, face } : typed);
    requestAnimationFrame(() => {
      const box = composer.current;
      box?.focus();
      box?.setSelectionRange(typed.length, typed.length);
    });
  };
  const latest = useRef({ forkFrom, rewound, id, send, editReply });
  latest.current = { forkFrom, rewound, id, send, editReply };
  const loadTool = useCallback((toolUseId: string) => api.chatTool(slug, latest.current.id!, toolUseId), [slug]);
  const toastError = useCallback((m: string) => void toast(m, { tone: "error" }), []);
  // Rewind's "N later messages" for every message in one pass.
  const counts = useMemo(() => laterCounts(entries), [entries]);
  const onScreen = [...waitingHandoff.map((h) => h.text), entries.findLast((e) => e.role === "assistant" && e.kind === "text")?.text ?? ""];
  const activity = chat?.activity && chat.activity !== "Starting…" && !repeats(chat.activity, onScreen) ? chat.activity : null;
  const empty = !tailFailed && page !== null && !entries.length && !pending.length && !running && !live;
  // The ring around the avatar of the turn Claude works in.
  useWorkingRing(scroller, running || !!live);
  const missing = !available || !!chat?.goneTeammate;
  const closed = missing || !!chat?.ticketId;
  // Key and Connect boxes (ask_keys, ask_connection) as in a ticket's chat.
  // Once the chat became a ticket only answered boxes stay (as their answered line): an open one is answered in the
  // ticket's chat, and this chat would refuse it.
  const showBox = (e: SessionEntry) => !!id && !!(e.keys || e.connect)
    && (!closed || !!(e.keys && chat?.keyCards?.[e.uuid]) || !!(e.connect && chat?.connectCards?.[e.uuid]));

  return (
    <div className="chat qc-thread">
      <div className="chat-log" ref={scroller} role="log" aria-live="off" aria-label="Conversation"
        onScroll={(e) => {
          const { gap } = noteScroll(e.currentTarget);
          if (gap < 60) setJump(null);
          else if (gap > 240) setJump((j) => j ?? { fresh: false });
        }}>
        {page === null && !tailFailed && <div className="muted" role="status"><span className="spinner" /> Loading the conversation…</div>}
        {page && page.start > 0 && (
          <div className="load-earlier" role="status">
            {earlier === "failed" && <span className="small">Couldn't load earlier messages. </span>}
            <button className="btn ghost small load-earlier" onMouseDown={e => e.preventDefault()}
              onClick={loadEarlier} disabled={earlier === "loading"}
              aria-label={earlier === "failed" ? "Retry loading earlier messages" : undefined}>
              {earlier === "loading" ? "Loading…" : earlier === "failed" ? "Retry" : `Load earlier (${page.start} more)`}
            </button>
          </div>
        )}
        {chat?.side && !chat.side.over && page && (
          <div className="chat-note">Knows the ticket's chat up to {timeAgo(chat.side.at) === "just now" ? "now" : timeAgo(chat.side.at)}.<span className="qc-side-said"> The ticket doesn't see this.</span></div>
        )}
        {empty && !chat?.side && (
          <div className="qc-empty">
            <p><b>Ask {claude} about this folder.</b> No ticket needed. {claude} can read and change files and run commands here, and knows this board.</p>
            {!id && unassigned && !draft && !sending && <>
              <p>An older draft has no recipient. You can review it here before sending.</p>
              <button className="btn" style={{ minHeight: "var(--tap)", whiteSpace: "normal", overflowWrap: "anywhere" }}
                onClick={() => {
                  if (!restoreDraft(browserStore(), slug, ai, unassigned)) {
                    toast("Couldn’t restore the draft. Reopen the chat and try again.", { tone: "error" });
                    return;
                  }
                  setUnassigned(null);
                  setDraft(unassigned);
                  composer.current?.focus();
                }}>Restore draft for {claude}</button>
            </>}
            <p className="muted small">Open History to return to a chat. Choose Make ticket in Chat actions to review a draft.</p>
          </div>
        )}
        {(() => {
          const grouped = group(entries, showBox);
          const isReply = (b: Block) => b.kind === "entry" && b.e.role === "assistant" && !b.e.commandOutput && !!replyText(b.e.text);
          const who = (b: Block) => b.kind !== "entry" ? "claude" : b.e.kind === "board" ? "board" : b.e.role === "user" ? "user" : b.e.commandOutput ? "command" : "claude";
          const streaming = !!live || waitingHandoff.length > 0;
          const { blocks, layout, deferredAt, liveStarts } = chatTimeline(grouped, who, isReply, streaming);
          const { stepsLive, workingRow } = liveProgress({
            running, streaming, lastBlock: grouped.at(-1)?.kind, turnSteps: blocks.at(-1)?.kind === "tools",
            userAfter: false, waitingOn: false, stalled: false,
          });
          const liveActivity = stopping ? "Stopping…" : activity;
          const newest = blocks.findLastIndex(isReply);
          const answer = blocks[newest]?.kind === "entry" ? blocks[newest].e : undefined;
          // Suggested replies under the newest answer, as in a ticket's chat.
          const replies = answer && !closed && !tailFailed ? quickReplies({
            replies: answer.replies, later: blocks.slice(newest + 1).map(who), old: false,
            busy: running || stopping || sending || streaming || pending.length > 0 || !!chat?.waiting || !!recovery.failure,
          }) : [];
          // A running reply on a new session cannot acknowledge a previous session's message.
          const faceOf = (b: Block) => (b.kind === "entry" ? b.e : b.items[0]).chatFace;
          const lastUser = blocks.findLastIndex((b) => who(b) === "user");
          const recipient = lastUser >= 0 ? faceOf(blocks[lastUser]) : null;
          const seenBy = recipient && !pending.length && (
            ((running || !!live) && liveFace === recipient) ||
            blocks.slice(lastUser + 1).some(b => who(b) === "claude" && faceOf(b) === recipient)
          ) ? speakers.get(recipient)?.name : undefined;
          // The reply being written and the working row continue Claude's turn when Claude spoke last.
          const last = blocks.at(-1);
          let tail = !liveStarts && last && who(last) === "claude" && !pending.some(p => !p.steer) ? faceOf(last) : null;
          const tailStart = (face?: string) => {
            const start = tail !== face;
            tail = face;
            return start;
          };
          /** One block (a message, or a run of tool calls with its line). */
          const drawBlock = (b: Block, i: number, l: TurnLayout) => {
            const divider = l.divider && <TimeDivider label={l.divider} />;
            if (b.kind === "agents") {
              return <>{divider}<Turn start={l.start} at={b.items[0].at}>
                <AgentRows slug={slug} ticketId={`chat:${id}`} items={b.items} old={false} chatId={id ?? undefined} />
              </Turn></>;
            }
            if (b.kind === "tools") {
              return (
                <Fragment key={b.items[0].uuid}>
                  {divider}
                  <Turn start={l.start} at={b.items[0].at}>
                    <StepsLine items={b.items} live={i === blocks.length - 1 ? stepsLive : false} activity={liveActivity}>
                      <ToolRows slug={slug} ticketId={`chat:${id}`} live={running} load={loadTool}
                        items={b.items.map((t) => ({ key: t.uuid, label: t.text, toolUseId: t.toolUseId ?? t.agent?.toolUseId, error: t.error }))} />
                    </StepsLine>
                  </Turn>
                </Fragment>
              );
            }
            const e = b.e;
            if (e.kind === "board") return <Fragment key={e.uuid}>{divider}<div className="chat-note"><TicketText text={e.text} /></div></Fragment>;
            if (e.role === "user") {
              const canGo = !!id && !!e.rewind && !closed;
              return (
                <Fragment key={e.uuid}>
                  {divider}
                  <UserMessage at={e.at} text={e.text} off={actionsOff} onError={toastError} seen={i === lastUser ? seenBy : undefined}
                    fork={canGo ? { title: chat!.title, chat: true, run: () => latest.current.forkFrom(e.uuid) } : undefined}
                    rewind={canGo ? {
                      later: counts.textAfter[b.index],
                      preview: () => api.chatRewindPreview(slug, id!, e.uuid),
                      apply: () => api.chatRewind(slug, id!, e.uuid),
                      onDone: (r) => latest.current.rewound(r),
                    } : undefined}>
                    <Markdown text={e.text} />
                  </UserMessage>
                </Fragment>
              );
            }
            if (e.commandOutput) {
              return (
                <Fragment key={e.uuid}>
                  {divider}
                  <div className="conv-msg assistant command-output">
                    <div className="conv-head">
                      <b>Claude Code</b>
                      {e.at && <time className="muted small" dateTime={e.at} title={fullTime(e.at)}>{timeAgo(e.at)}</time>}
                    </div>
                    <Markdown text={e.text} />
                  </div>
                </Fragment>
              );
            }
            const shown = () => simpler.textFor(e.uuid) ?? replyText(e.text);
            const box = showBox(e) ? (
              <>
                {e.keys && (
                  <KeysBox slug={slug} chatId={id!} uuid={e.uuid} ask={e.keys} answered={chat?.keyCards?.[e.uuid]}
                    old={counts.lastKeys > b.index} onError={toastError} />
                )}
                {e.connect && (
                  <ConnectBox slug={slug} chatId={id!} uuid={e.uuid} ask={e.connect} answered={chat?.connectCards?.[e.uuid]}
                    old={counts.lastConnect > b.index} onError={toastError} />
                )}
              </>
            ) : null;
            if (box && !e.text) return <Fragment key={e.uuid}>{divider}<Turn start={l.start} at={e.at}>{box}</Turn></Fragment>;
            return (
              <Fragment key={e.uuid}>
                {divider}
                <Turn start={l.start} at={e.at}>
                  <div className="reply-text"><Markdown text={shown()} drafts guarded={simpler.textFor(e.uuid) !== null} /></div>
                  {replyText(e.text) && (
                    <ReplyActions text={shown} simpler={id && simplifiable(e) ? simpler.link(e.uuid) : undefined}
                      extra={sideOf && sideChats && <button type="button" className="act-btn" title="Puts it in the ticket's message box as a quote. Nothing is sent."
                        onClick={() => sideChats.add(sideOf, shown())}>Add to ticket chat</button>}
                      newest={i === newest} lastOfTurn={l.lastReply} active={simpler.active(e.uuid)} />
                  )}
                  {box}
                </Turn>
              </Fragment>
            );
          };
          const rows = blocks.map((b, i) => {
            const l = layout[i];
            const lastTools = b.kind === "tools" && i === blocks.length - 1 ? stepsLive : false;
            // Its "3m ago": the text, not the clock, so old messages aren't drawn again every 30 seconds.
            const at = (b.kind !== "entry" ? b.items[0] : b.e).at;
            const speaker = speakerOf(faceOf(b));
            const base = [slug, id, speaker?.handle, speaker?.name, at ? timeAgo(at) : "", l.start, l.lastReply, l.divider, i === newest];
            // What the block shows that can change besides its entries: it is drawn again only then.
            const deps = b.kind !== "entry" ? [...base, running, lastTools, lastTools ? liveActivity : null, ...b.items]
              : b.e.role === "user" ? [...base, b.e, actionsOff, chat?.title, closed, counts.textAfter[b.index], i === lastUser, seenBy]
              : [...base, b.e, simpler.sig(b.e.uuid), ...(b.e.keys || b.e.connect ? [showBox(b.e), chat?.keyCards?.[b.e.uuid], chat?.connectCards?.[b.e.uuid], counts.lastKeys > b.index, counts.lastConnect > b.index] : [])];
            const row = <MemoBlock deps={deps} render={() => (
              <ChatTeammate.Provider value={speaker}>{drawBlock(b, i, l)}</ChatTeammate.Provider>
            )} />;
            const face = faceOf(b) ?? "";
            // Always the same wrapper: a row drawn anew when its buttons come or go would lose what is typed in its box.
            return <Fragment key={b.kind !== "entry" ? b.items[0].uuid : b.e.uuid}>
              {row}
              {i === newest && replies.length > 0 && <Turn start={false} avatar={null} className="no-av">
                <QuickReplies replies={replies} onTap={(t) => void latest.current.send(t, undefined, false, face)} onEdit={(t) => latest.current.editReply(t, face)} />
              </Turn>}
            </Fragment>;
          });
          const summary = rows.splice(deferredAt);
          return (
            <>
              {rows}
              {pending.filter((p) => !p.steer).map((p, i) => (
                <UserMessage key={i} text={p.text} sending={!handedOver(p, running)} seen={handedOver(p, running) ? claude : undefined} off={null} onError={() => {}}><Markdown text={p.text} /></UserMessage>
              ))}
              <ChatTeammate.Provider value={liveSpeaker}>
                {waitingHandoff.map((h) => (
                  <ChatTeammate.Provider key={h.at} value={speakerOf(h.chatFace)}>
                    <Turn start={tailStart(h.chatFace)} className="live">
                      {liveView(h.text).text && <div className="reply-text"><Markdown text={liveView(h.text).text} drafts /></div>}
                    </Turn>
                  </ChatTeammate.Provider>
                ))}
                {live && (
                  <ChatTeammate.Provider value={speakerOf(stream.chatFace)}>
                    <Turn start={tailStart(stream.chatFace)} className="live">
                      <div aria-busy="true">{liveView(live).text && <div className="reply-text writing"><Markdown text={liveView(live).text} drafts /></div>}</div>
                    </Turn>
                  </ChatTeammate.Provider>
                )}
                {summary}
                <ReplyAnnouncer live={!!live} />
                {workingRow && <WorkingRow start={tailStart(liveFace)} startedAt={replyStartedAt} activity={liveActivity} />}
              </ChatTeammate.Provider>
            </>
          );
        })()}
        {pending.filter((p) => p.steer).map((p, i) => (
          <div key={i} className="me-wrap">
            <div className="conv-msg user pending"><Markdown text={p.text} /></div>
            <div className="me-meta"><ClockIcon size={12} aria-hidden />Queued · {claude} reads it at its next step</div>
          </div>
        ))}
        {!!chat?.waiting && !running && (
          <div className="chat-note">{chat.waiting === 1 ? "Your message goes" : `${chat.waiting} messages go`} to {claude} once the board has restarted.</div>
        )}
        {missing && chat && !chat.ticketId && <div className="chat-note">
          <p>Choose a teammate to continue this chat.</p>
          <Select ariaLabel="Chat teammate" value={choice?.id ?? ""} onChange={id => { if (!assigning) setTarget(id); }}
            options={targets.map(t => ({ value: t.id, label: t.name }))} />
          <button className="btn primary" disabled={!choice || assigning} onClick={() => void assign()}>
            {choice ? "Continue with " + choice.name : "Choose a teammate"}
          </button>
        </div>}
        {chat?.error && !chat.accountBlock && !running && !closed && <ErrorTurn error={chat.error} onRetry={() => send(RETRY)} retryDisabled={sending} />}
        {chat?.ticketId && (
          <div className="banner info inline qc-closed" role="status">
            <span>This chat became a ticket. The conversation carries on in the ticket's chat.</span>
            <span className="qc-closed-actions">
              <button className="btn small" onClick={() => onOpenTicket(chat!.ticketId!)}>Open the ticket</button>
              <button className="btn ghost small" onClick={onNew}>New chat</button>
            </span>
          </div>
        )}
      </div>
      <div className="chat-jump">{jump && <JumpLatest fresh={jump.fresh} onClick={toBottom} />}<AskAbout log={scroller} box={composer} setDraft={setDraft} /></div>
      {tailFailed && (
        <div className="banner warn inline recovery qc-read-error" role="status">
          <span>{page ? "Couldn't refresh messages." : "Couldn't load messages."}</span>
          <button className="btn small" disabled={retrying} onMouseDown={e => e.preventDefault()}
            aria-label={page ? "Retry refreshing messages" : "Retry loading messages"}
            onClick={e => {
              if (retryPending.current) return;
              if (document.activeElement === e.currentTarget) composer.current?.focus({ preventScroll: true });
              retryPending.current = true;
              setRetrying(true);
              void loadTail();
            }}>{retrying ? "Retrying…" : "Retry"}</button>
        </div>
      )}
      {!closed && undo && !running && (
        <UndoBar info={undo} off={actionsOff} onError={(m) => toast(m, { tone: "error" })} onUndone={undoRewound}
          undo={() => api.chatUndoRewind(slug, id!)} />
      )}
      {!closed && undone && !undo && <UndoneNote line={undone} onClose={() => setUndone(null)} />}
      {!closed && block && (
        <div className="banner inline qc-block send-recovery" role="alert">
          {block.info.code === "owner-missing"
            ? <span tabIndex={0}>This message wasn’t sent. Send it to {name}?<br /><strong>{block.text}</strong></span>
            : <span>{block.info.error}</span>}
          {/* Refused again: the kept message can still be tried. */}
          {keptBlock && block.text === keptBlock.text && (
            <button className="btn small" onClick={() => send(keptBlock.text, undefined, keptBlock.info.code === "owner-missing")} disabled={sending} title="Goes on where the chat stopped">{sending ? "Trying…" : "Try again"}</button>
          )}
          {block === sendBlock && <button className="icon-btn" onClick={() => setBlock(null)} aria-label="Dismiss"><CloseIcon size={14} /></button>}
        </div>
      )}
      {!closed && redirect && (
        <ConfirmDialog title="Send this message?" confirmLabel={`Send to ${name}`} cancelPrimary
          onCancel={() => setRedirect(null)} onConfirm={() => {
            setRedirect(null);
            if ((redirect.given ?? draft).trim() === redirect.text) send(redirect.given, redirect.retry, true, redirect.tapped);
          }}>
          This chat may have changed teammates. Check the message before sending it to {name}.
          <p>{redirect.text.slice(0, 180)}{redirect.text.length > 180 && "…"}</p>
        </ConfirmDialog>
      )}
      {!closed && <SendRecovery failure={recovery.failure} retry={() => send(recovery.failure?.text, recovery.failure)}
        dismiss={recovery.dismiss} focus={() => { if (!isTouch()) composer.current?.focus(); }}
        disabled={sending || stopping || images.uploading || images.interrupted} />}
      {!closed && (
        <ChatComposer speechDraft={setDraft} speechFace={id ? ai : undefined} phone={phone} target={composer} images={images} draft={draft} setDraft={setDraft}
          running={running} stopping={stopping} onStop={stop} onSend={() => { if (isTouch()) composer.current?.blur(); void send(); }} sendOff={sending}
          hint={<KeyHint keys="M" inset className="qc-compose-hint" />}
          field={{
            placeholder: running ? "Add to your question…" : chat?.side ? "Ask about this ticket" : `Message ${claude}`,
            "aria-label": `Message to ${claude}`,
            onKeyDown: (e) => {
              if (enterSends(e)) {
                e.preventDefault();
                send();
              }
            },
          }}
          context={chat && claudeAi && <ContextChip slug={slug} kind="chat" id={chat.id} ai={claude} openRequest={contextRequest} />}
          meta={<span className="muted small composer-hint composer-keys">Enter to send · Shift+Enter for a new line</span>}
        />
      )}
    </div>
  );
}
