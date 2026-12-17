import { Fragment, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { gapOf } from "../chat/chatFollow";
import { useChatFollow } from "../../hooks/useChatFollow";
import { ContextChip } from "../chat/ContextPanel";
import { api, DEFAULT_CHAT_AI, onReconnect, subscribe, type AccountBlock, type FloatingAi, type Profile, type QuickChat, type RewindResult, type SessionEntry, type Ticket } from "../../lib/api";
import { openFeatures } from "../family/family";
import { AttachmentChips } from "../../components/AttachmentChips";
import { autoGrow } from "../../lib/autoGrow";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { browserStore, draftKey, save } from "../../lib/drafts";
import { FeatureChoice, useFeatureChoice } from "../board/FeatureChoice";
import { Modal } from "../../components/Modal";
import { enterSends } from "../../lib/enterSends";
import { ArrowDownIcon, ChevronDownIcon, ChevronLeftIcon, ClockIcon, CloseIcon, FolderIcon, MaximizeIcon, MinusIcon, MoreIcon, PlusIcon, RestoreIcon, TicketIcon, TrashIcon } from "../../components/icons";
import { HeaderMenu } from "../../app/HeaderMenu";
import { afterBackSteps } from "../../app/backEntry";
import { ImagePickButton } from "../../components/ImagePickButton";
import { useImagePaste } from "../../lib/imagePaste";
import { KeyHint } from "../../components/KeyHint";
import { isNewChatKey, isTyping, quickChatKey, stepChat } from "../../app/keynav";
import { isMac } from "../../lib/platform";
import { useLayer } from "../../lib/layers";
import { expired, handoff as handoffOf, liveView, repeats, saved, withHandoff, type Handoff } from "../../lib/liveReply";
import { liveProgress, norm } from "../../lib/pendingBubbles";
import { UndoBar, UndoneNote, UserMessage, undoFromRewind, undoFromState, type UndoInfo } from "../chat/MessageActions";
import { draftAfterUndo } from "../chat/messageText";
import { MoreSheet } from "../../app/PhoneNav";
import { restoredDraft, rewindOff } from "../ticket/rewindText";
import { fullTime, timeAgo } from "../../lib/time";
import { toast } from "../../components/toast";
import { ToolRows } from "../chat/ToolRows";
import { KeysBox } from "../connections/KeysBox";
import { ConnectBox } from "../connections/ConnectBox";
import { useSavedAvatars } from "../avatar/AvatarFace";
import { botName, type NamedBot } from "../avatar/avatarLook";
import { AiChips, AiSwitch } from "./AiPick";
import { aiLine, aiName, faceId, kindOfId } from "./floatingAis";
import { ChatBot, ChatTeammate, ClaudeFace, ErrorTurn, ReplyActions, ReplyAnnouncer, SendOrStop, StepsLine, TimeDivider, Turn, WorkingRow, useWorkingRing } from "../chat/ConvTurn";
import { layoutTurns, mergeTurnSteps, type TurnLayout } from "../chat/chatTurns";
import { keepSame, laterCounts, MemoBlock } from "../chat/chatMemo";
import { useChatSimpler } from "../ticket/Simpler";
import { replyText, simplifiable } from "../ticket/simplifyText";
import { Markdown } from "../chat/Transcript";
import { TicketText } from "../../components/TicketText";
import { useNow } from "../../hooks/useNow";
import { usePersistentState } from "../../hooks/usePersistentState";

/**
 * The chat each board last had open with each teammate ("" = a new, empty one), so the window and the Ask tab reopen it.
 * Claude keeps the key it had when it was the only one.
 */
const SELECTED_KEY = "ckanban.chat.";
const selectedKey = (slug: string, ai: string) => SELECTED_KEY + slug + (ai === DEFAULT_CHAT_AI ? "" : `|${ai}`);
const readSelected = (slug: string, ai: string): string | null | undefined => {
  try {
    let v = localStorage.getItem(selectedKey(slug, ai));
    // Claude's: the key of one of its accounts, from when each had its own face.
    for (let i = 0; v === null && ai === DEFAULT_CHAT_AI && i < localStorage.length; i++) {
      const k = localStorage.key(i)!;
      const [board, face] = k.slice(SELECTED_KEY.length).split("|");
      if (k.startsWith(SELECTED_KEY) && board === slug && face && face !== ai && faceId(face) === ai) v = localStorage.getItem(k);
    }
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
 * Quick chats with one teammate in the board's folder, no ticket: the phone's Ask tab (full screen, chips under the top
 * bar, Chats and ⋯ open bottom sheets) and the computer's floating chat window (FloatingChats.tsx; Past chats slides
 * over the conversation). Each teammate has its own chats (`?ai=`, Claude's on every account together); the same chats
 * show on both. Each runs on the daemon, so a reply keeps going when the window or page is closed. The caller remounts
 * it (key) when the teammate changes.
 */
export function QuickChatPane({ profile, phone, onOpenTicket, onBack, ai, ais, fresh, onSwitchAi, onChoose, big, onBig, onMinimise, switchRequest }: {
  profile: Profile;
  phone: boolean;
  onOpenTicket: (id: string) => void;
  /** Phone: the top bar's ‹, back to the board (the same history entry as the Back gesture, App.tsx). */
  onBack?: () => void;
  /** Who this chat is with: a face id (`claude`, `codex`, `teammate:qa`...). */
  ai: string;
  /** Everyone who can float on this board (null while loading). */
  ais: FloatingAi[] | null;
  /** Faces with a new reply (the phone chips' dots). */
  fresh?: Set<string>;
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
  const name = info ? aiName(info, saved) : botName(saved, bot);
  const mate = useMemo(() => (ai.startsWith("teammate:") ? { handle: info?.teammate ?? ai.slice("teammate:".length), name } : null), [ai, info?.teammate, name]);
  const [chats, setChats] = useState<QuickChat[] | null>(null);
  const [selected, setSelected] = useState<string | null | undefined>(() => readSelected(slug, ai));
  // Changes when the user picks a chat (not when a new chat gets its id), so the open thread keeps its state then.
  const [threadKey, setThreadKey] = useState(0);
  const [sheet, setSheet] = useState<"list" | "menu" | null>(null);
  // Computer: Past chats shows over the conversation.
  const [history, setHistory] = useState(false);
  const historyBtn = useRef<HTMLButtonElement>(null);
  const [renaming, setRenaming] = useState<QuickChat | null>(null);
  const [deleting, setDeleting] = useState<QuickChat | null>(null);
  const [making, setMaking] = useState(false);
  // Make ticket with open features on the board: which one the new ticket joins (null: no choice open).
  const [choosing, setChoosing] = useState<{ chat: QuickChat; tickets: Ticket[] } | null>(null);

  // The list comes 50 at a time, newest first: next names where "Load older" goes on (null: no older chat).
  const [next, setNext] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const load = useCallback(() => api.chats(slug, null, ai).then((p) => {
    setChats(p.chats);
    setNext(p.next);
  }).catch((e) => toast(`Couldn't load the chats: ${e.message}`, { tone: "error" })), [slug, ai]);
  const loadOlder = () => {
    if (!next || loadingOlder) return;
    setLoadingOlder(true);
    api.chats(slug, next, ai).then((p) => {
      // A chat already in the list (moved up by a new message, or the open one fetched on its own) stays once.
      setChats((cs) => [...(cs ?? []), ...p.chats.filter((c) => !cs?.some((x) => x.id === c.id))].sort(newestFirst));
      setNext(p.next);
    }).catch((e) => toast(`Couldn't load older chats: ${e.message}`, { tone: "error" })).finally(() => setLoadingOlder(false));
  };
  useEffect(() => {
    setChats(null);
    setNext(null);
    setSelected(readSelected(slug, ai));
    setThreadKey((n) => n + 1);
    load();
    return onReconnect(load);
  }, [slug, ai]);
  useEffect(() => subscribe((e) => {
    if (e.type === "chat.updated" && e.profile === slug) {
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
  const currentId = selected === undefined ? (latest && !latest.ticketId ? latest.id : null) : selected;
  const current = currentId ? chats?.find((c) => c.id === currentId) ?? null : null;
  // A picked chat that isn't in the pages loaded so far is fetched on its own; one that is gone (deleted elsewhere) or
  // is with someone else now: fall back to a new one.
  const fetching = useRef<string | null>(null);
  useEffect(() => {
    if (!chats || !currentId || current) return;
    if (next === null) return pick(null);
    if (fetching.current === currentId) return;
    fetching.current = currentId;
    api.chat1(slug, currentId).then((c) => {
      if (c.face !== ai) return pick(null);
      setChats((cs) => (cs && !cs.some((x) => x.id === c.id) ? [...cs, c].sort(newestFirst) : cs));
    }).catch(() => pick(null)).finally(() => { fetching.current = null; });
  }, [chats, currentId, current, next]);

  const pick = (id: string | null) => {
    setSelected(id);
    writeSelected(slug, ai, id);
    setThreadKey((n) => n + 1);
    setSheet(null);
    setHistory(false);
  };

  // Computer: Past chats closes on Esc first (a layer above the window), on a pick and on a press outside it.
  const root = useRef<HTMLDivElement>(null);
  useLayer(() => {
    setHistory(false);
    historyBtn.current?.focus({ preventScroll: true });
  }, { active: history });
  useEffect(() => {
    if (!history) return;
    const list = root.current?.querySelector<HTMLElement>(".qc-list");
    list?.querySelector<HTMLElement>(".qc-row.cur, .qc-row")?.focus({ preventScroll: true });
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!list?.contains(t) && !historyBtn.current?.contains(t)) setHistory(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [history]);

  // Single keys on a computer (see quickChatKey), while the keyboard is in the chat window and not in a text box. The
  // board's single keys stay quiet in the window (inDock), so these never clash with them.
  // Where the keyboard goes once a chat picked by key has rendered: its message box (new chat) or its row in the list.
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
    if (phone || !scope) return;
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

  const created = (c: QuickChat) => {
    setChats((cs) => [c, ...(cs ?? []).filter((x) => x.id !== c.id)]);
    setSelected(c.id);
    writeSelected(slug, ai, c.id);
  };

  // With an open feature on the board, ask which one the ticket joins first; with none, one click makes it.
  const makeTicket = async (c: QuickChat) => {
    if (making) return;
    setMaking(true);
    let tickets: Ticket[] = [];
    try {
      // Open work with whole families is all openFeatures looks at (not the board's every Done ticket).
      tickets = (await api.boardTickets(slug)).tickets;
    } catch {}
    if (openFeatures(tickets).length) {
      setMaking(false);
      setChoosing({ chat: c, tickets });
      return;
    }
    await makeTicketNow(c);
  };

  const makeTicketNow = async (c: QuickChat, partOf?: string) => {
    setMaking(true);
    try {
      const r = await api.chatTicket(slug, c.id, partOf);
      setChoosing(null);
      setChats((cs) => cs?.map((x) => (x.id === c.id ? r.chat : x)) ?? cs);
      toast("Ticket made from the chat. It's in Backlog and its chat carries on from here.", { tone: "ok" });
      // The ticket owns that conversation now: a fresh chat here, so two replies never share it.
      pick(null);
      // After the feature-choice dialog has gone back over its history entry, or the ticket's entry would sit on a dead one.
      afterBackSteps(() => onOpenTicket(r.ticket.id));
    } catch (e: any) {
      toast(`Couldn't make the ticket: ${e.message}`, { tone: "error" });
    } finally {
      setMaking(false);
    }
  };

  const canMake = !!current && current.started && !current.ticketId && !current.running;
  const makeTitle = !current ? `Send ${name} a message first` : current.ticketId ? "This chat is already a ticket"
    : current.running ? `Wait for ${name}'s reply to finish` : !current.started ? `Send ${name} a message first`
    : "Turn this chat into a Backlog ticket that carries on the conversation";

  // Make ticket sits right above the message box (away from New chat at the top), once the chat has started and
  // isn't a ticket yet. While the AI replies it stays put but off, and its line says why.
  const makeBar = current && current.started && !current.ticketId ? (
    <div className="qc-make">
      <span className="qc-make-text">{current.running ? `Wait for ${name}'s reply to finish to make a ticket.` : `Want ${name} to keep working on this?`}</span>
      <button type="button" className="btn small qc-make-btn" onClick={() => makeTicket(current)} disabled={!canMake || making} title={makeTitle}>
        <TicketIcon size={phone ? 16 : 14} aria-hidden />{making ? "Making ticket…" : "Make ticket"}
      </button>
    </div>
  ) : null;

  const thread = (
    <ChatThread key={`${slug}:${ai}:${threadKey}`} slug={slug} ai={ai} claudeAi={bot === "claude"} name={name} chat={current} phone={phone} makeBar={makeBar} onCreated={created}
      onForked={(c) => {
        setChats((cs) => [c, ...(cs ?? []).filter((x) => x.id !== c.id)]);
        pick(c.id);
      }} onOpenTicket={onOpenTicket} onNew={() => pick(null)} />
  );
  const dialogs = (
    <>
      {choosing && <MakeTicketDialog chat={choosing.chat} tickets={choosing.tickets} busy={making}
        onClose={() => setChoosing(null)} onMake={(partOf) => makeTicketNow(choosing.chat, partOf)} />}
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
          <p>Removes <b>{deleting.title}</b> from this board's chats.{deleting.running ? ` ${name}'s reply stops.` : ""}{deleting.ticketId ? " The ticket made from it stays." : ""}</p>
        </ConfirmDialog>
      )}
    </>
  );
  const where = (
    <div className="qc-where" title={profile.path}><FolderIcon size={14} aria-hidden /><span>Works in the board folder · {profile.name}{current?.claudeAccount ? ` · answered on Claude account ${current.claudeAccount.name}` : ""}</span></div>
  );

  if (phone) {
    // New chat is the round + in the top bar and Make ticket the bar above the message box, so ⋯ keeps the rest.
    const items = [
      ...(current?.ticketId ? [{ label: "Open the ticket", onSelect: () => onOpenTicket(current.ticketId!) }] : []),
      ...(current ? [
        { label: "Rename", onSelect: () => setRenaming(current) },
        { label: "Delete chat", icon: <TrashIcon size={16} />, danger: true, onSelect: () => setDeleting(current) },
      ] : []),
    ];
    const chips = (ais ?? []).filter((a) => a.floating);
    return (
      <Speaker bot={bot} mate={mate}>
        <div className="qc qc-phone">
          {/* Full screen like the ticket chat (no app header or tab bar): ‹ to the board, the title opens the chat list,
              the round + starts a new chat, ⋯ holds Rename and Delete. Under it, a chip per floating teammate and Edit. */}
          <div className="qc-head">
            <button className="icon-btn pp-btn" onClick={onBack} aria-label="Back to the board" title="Back to the board"><ChevronLeftIcon size={20} /></button>
            <button className="qc-title-btn" onClick={() => setSheet("list")} aria-haspopup="dialog" aria-label={`${current?.title ?? "New chat"}. Show all chats with ${name}`}>
              <span className="qc-title">{current?.title ?? "New chat"}</span><ChevronDownIcon size={12} aria-hidden />
            </button>
            <button className="qc-plus" onClick={() => pick(null)} aria-label="New chat" title="New chat"><PlusIcon size={20} /></button>
            {items.length > 0 && <button className="icon-btn pp-btn" onClick={() => setSheet("menu")} aria-label="Chat actions"><MoreIcon size={20} /></button>}
          </div>
          {ais && <AiChips ais={chips} current={ai} fresh={fresh ?? new Set()} onPick={(id) => id !== ai && onSwitchAi(id)} onEdit={onChoose} />}
          {where}
          {thread}
          {sheet === "list" && (
            <ChatListSheet name={name} chats={chats} currentId={currentId} onPick={pick} onClose={() => setSheet(null)} onOlder={next ? loadOlder : undefined} loadingOlder={loadingOlder} />
          )}
          {sheet === "menu" && <MoreSheet label="Chat actions" items={items} onClose={() => setSheet(null)} />}
          {dialogs}
        </div>
      </Speaker>
    );
  }

  // The computer's floating window: the teammate (a click switches it), Past chats, New chat, ⋯, bigger, minimise.
  const actions = current ? [
    ...(current.ticketId ? [{ label: "Open the ticket", onSelect: () => onOpenTicket(current.ticketId!), separator: true }] : []),
    { label: "Rename", onSelect: () => setRenaming(current), separator: true },
    { label: "Delete chat", icon: <TrashIcon size={14} />, danger: true, onSelect: () => setDeleting(current) },
  ] : [];
  return (
    <Speaker bot={bot} mate={mate}>
      <div className={`qc qc-float${history ? " history-open" : ""}`} ref={root} tabIndex={-1}>
        <div className="qc-float-head">
          <AiSwitch ai={info} ais={ais} sub={current?.title ?? (info ? aiLine(info) : "New chat")} onSwitch={onSwitchAi} onChoose={onChoose} request={switchRequest} />
          <button ref={historyBtn} className={`icon-btn qc-hbtn${history ? " on" : ""}`} onClick={() => setHistory((o) => !o)}
            aria-expanded={history} aria-pressed={history} aria-label={`Past chats with ${name}`} title="Past chats">
            <ClockIcon size={16} />
          </button>
          <button className="icon-btn qc-hbtn" onClick={newChat} aria-label="New chat" title={`New chat (${isMac ? "⌘⇧O" : "Ctrl+Shift+O"})`}>
            <PlusIcon size={16} />
          </button>
          {actions.length > 0 && <HeaderMenu label="Chat actions" theme={false} items={actions} />}
          <button className="icon-btn qc-hbtn" onClick={onBig} aria-pressed={!!big} aria-label={big ? "Smaller window" : "Bigger window"} title={big ? "Smaller window" : "Bigger window"}>
            {big ? <RestoreIcon size={16} /> : <MaximizeIcon size={16} />}
          </button>
          <button className="icon-btn qc-hbtn" onClick={onMinimise} aria-label="Minimise" title={`Minimise (Esc). ${name}'s reply keeps going.`}>
            <MinusIcon size={16} />
          </button>
        </div>
        {where}
        <div className="qc-float-body">
          {thread}
          {history && (
            <div className="qc-list qc-hist" role="region" aria-label={`Past chats with ${name}`}>
              <div className="qc-hist-head">Past chats with {name}</div>
              <button className={`qc-row qc-new${currentId === null ? " cur" : ""}`} onClick={newChat}>
                <PlusIcon size={14} /> New chat<KeyHint keys={currentId && chats?.[0]?.id === currentId ? "O · ," : "O"} inset />
              </button>
              <ChatRows name={name} chats={chats} currentId={currentId} onPick={pick} hints onOlder={next ? loadOlder : undefined} loadingOlder={loadingOlder} />
            </div>
          )}
        </div>
        {dialogs}
      </div>
    </Speaker>
  );
}

/** Whose face and name the conversation shows. */
function Speaker({ bot, mate, children }: { bot: NamedBot; mate: { handle: string; name: string } | null; children: ReactNode }) {
  return <ChatBot.Provider value={bot}><ChatTeammate.Provider value={mate}>{children}</ChatTeammate.Provider></ChatBot.Provider>;
}

/** Make ticket when the board has open features: add the new ticket to one of them, or keep it on its own. */
function MakeTicketDialog({ chat, tickets, busy, onClose, onMake }: {
  chat: QuickChat;
  tickets: Ticket[];
  busy: boolean;
  onClose: () => void;
  onMake: (partOf?: string) => void;
}) {
  const fc = useFeatureChoice(tickets, chat.title, chat.firstMessage ?? "");
  const ready = fc.choice !== "other" || !!fc.partOf;
  return (
    <Modal title="Make a ticket from this chat" onClose={onClose}>
      <form className="form" onSubmit={(e) => {
        e.preventDefault();
        if (!busy && ready) onMake(fc.partOf);
      }}>
        <p className="muted small">The ticket goes to Backlog and its chat carries on this conversation.</p>
        <FeatureChoice state={fc} />
        <div className="form-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn primary" disabled={busy || !ready}>{busy ? "Making ticket…" : "Make ticket"}</button>
        </div>
      </form>
    </Modal>
  );
}

/** The daemon's order: last message first, then created, then id. */
const newestFirst = (a: QuickChat, b: QuickChat) =>
  b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** `hints`: the computer's list, where , and . step to the row above / below the open chat (badges on those rows). */
/** onOlder: older chats are left to load (the "Load older" row at the end). */
function ChatRows({ name, chats, currentId, onPick, hints, onOlder, loadingOlder }: {
  name: string; chats: QuickChat[] | null; currentId: string | null; onPick: (id: string) => void; hints?: boolean; onOlder?: () => void; loadingOlder?: boolean;
}) {
  useNow();
  if (chats === null) return <div className="muted small qc-list-note"><span className="spinner" /> Loading…</div>;
  if (!chats.length) return <div className="muted small qc-list-note">No chats with {name} yet. Ask anything about this folder.</div>;
  return (
    <>
      {chats.map((c, i) => (
        <button key={c.id} className={`qc-row${c.id === currentId ? " cur" : ""}`} onClick={() => onPick(c.id)} title={c.title}>
          {hints && chats[i + 1]?.id === currentId && <KeyHint keys="," inset />}
          {hints && (i > 0 ? chats[i - 1].id === currentId : currentId === null) && <KeyHint keys="." inset />}
          <span className="qc-row-title">{c.running && <ClaudeFace mood="working" size={24} />}<span className="qc-row-name">{c.title}</span></span>
          <span className="qc-row-meta">
            <time dateTime={c.updatedAt} title={fullTime(c.updatedAt)}>{timeAgo(c.updatedAt)}</time>
            {c.goneTeammate && <span className="qc-tag quiet">with {c.goneTeammate}</span>}
            {c.ticketId && <span className="qc-tag">made ticket</span>}
            {c.error && !c.running && <span className={`qc-tag ${c.accountBlock ? "quiet" : "err"}`}>{c.accountBlock ? "waiting" : "failed"}</span>}
          </span>
        </button>
      ))}
      {onOlder && (
        <button type="button" className="show-more-row qc-older" onClick={onOlder} disabled={loadingOlder}>
          {loadingOlder && <span className="spinner" />} Load older
        </button>
      )}
    </>
  );
}

/** Phone: the chat list as a bottom sheet (Modal.tsx: focus trap, swipe down, Back and Esc close it). */
function ChatListSheet({ name, chats, currentId, onPick, onClose, onOlder, loadingOlder }: {
  name: string; chats: QuickChat[] | null; currentId: string | null; onPick: (id: string | null) => void; onClose: () => void; onOlder?: () => void; loadingOlder?: boolean;
}) {
  return (
    <Modal title={`Chats with ${name}`} onClose={onClose} className="qc-sheet" focusDialog>
      <div className="qc-sheet-body">
        <button className="sheet-item qc-sheet-new" onClick={() => onPick(null)}><PlusIcon size={16} /><span className="sheet-label">New chat</span></button>
        <ChatRows name={name} chats={chats} currentId={currentId} onPick={onPick} onOlder={onOlder} loadingOlder={loadingOlder} />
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
type Block = { kind: "entry"; e: SessionEntry; index: number } | { kind: "tools"; items: SessionEntry[] };

/** showBox: this entry's key or Connect box is shown (see `showBox` in the view); box entries have no text. */
function group(entries: SessionEntry[], showBox: (e: SessionEntry) => boolean): Block[] {
  const out: Block[] = [];
  entries.forEach((e, index) => {
    if (e.kind === "tool" || e.kind === "agent" || e.kind === "workflow") {
      const prev = out.at(-1);
      if (prev?.kind === "tools") prev.items.push(e);
      else out.push({ kind: "tools", items: [e] });
    } else if (e.text || e.kind === "board" || showBox(e)) out.push({ kind: "entry", e, index });
  });
  return out;
}

/** A 409 that says whoever the chat is with can't answer now (AccountBlock), else null. */
function accountBlock(e: unknown): AccountBlock | null {
  const x = e as { status?: number; body?: unknown };
  const b = x?.body as Partial<AccountBlock> | undefined;
  return x?.status === 409 && b && typeof b.code === "string" && b.code.startsWith("account-") && typeof b.error === "string" ? (b as AccountBlock) : null;
}

const delivered = (entries: SessionEntry[], text: string) => entries.some((e) => e.role === "user" && norm(e.text) === norm(text));

/** One chat's conversation and message box (chat null: a new chat, made by its first message). */
function ChatThread({ slug, ai, claudeAi, name, chat, phone, makeBar, onCreated, onForked, onOpenTicket, onNew }: {
  slug: string;
  /** Who a new chat is with (a face id). */
  ai: string;
  /** It runs on Claude (which has the Context chip). */
  claudeAi: boolean;
  /** Its plain name ("Claude", "QA lead"). */
  name: string;
  chat: QuickChat | null;
  phone: boolean;
  /** The Make ticket bar, shown right above the message box. */
  makeBar: ReactNode;
  onCreated: (c: QuickChat) => void;
  /** Fork from here made this chat: open it. */
  onForked: (c: QuickChat) => void;
  onOpenTicket: (id: string) => void;
  onNew: () => void;
}) {
  const id = chat?.id ?? null;
  const claude = name;
  // It rests (every account it may use is out of usage) or is signed out: the board's words, with until when.
  const [sendBlock, setBlock] = useState<{ text: string; info: AccountBlock } | null>(null);
  // The same saved on the chat (a limit in the middle of a reply, a box answer's reply, a queued message): shown until
  // the next message, with what would go on.
  const keptBlock = chat?.accountBlock && !chat.running ? { text: chat.accountBlock.unsent, info: chat.accountBlock } : null;
  const block = sendBlock ?? keptBlock;
  const [page, setPage] = useState<{ entries: SessionEntry[]; start: number } | null>(id ? null : { entries: [], start: 0 });
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [pending, setPending] = useState<{ text: string; steer: boolean }[]>([]);
  const [live, setLive] = useState("");
  const liveRef = useRef("");
  liveRef.current = live;
  const [handoff, setHandoff] = useState<Handoff[]>([]);
  const entriesRef = useRef<SessionEntry[]>([]);
  const [draft, setDraft] = usePersistentState(draftKey(slug, `chat-${id ?? "new"}`), () => "", (v) => !v.trim(), (v) => typeof v === "string");
  const images = useImagePaste(setDraft);
  const composer = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const keepOffset = useRef<number | null>(null);
  const [jump, setJump] = useState<{ fresh: boolean } | null>(null);
  // Follows new content at the bottom, and stays at the bottom when the log shrinks (the message box grew).
  const { stickToBottom, lastGap, pressing, noteScroll } = useChatFollow(scroller, () => setJump((j) => (j?.fresh ? j : { fresh: true })));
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
    const r = await api.chatConversation(slug, id);
    if (seq !== tailSeq.current) return null;
    setPage((prev) => {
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
    });
    return r.entries;
  }, [slug, id]);
  useEffect(() => {
    loadTail().catch(() => setPage((p) => p ?? { entries: [], start: 0 }));
  }, [loadTail]);
  useEffect(() => (id ? onReconnect(() => void loadTail().catch(() => {})) : undefined), [id, loadTail]);
  useLayoutEffect(() => autoGrow(composer.current), [draft, phone]);

  useEffect(() => subscribe((e) => {
    if (!id || (e.type !== "chat.draft" && e.type !== "chat.activity" && e.type !== "chat.updated") || e.profile !== slug || e.id !== id) return;
    if (e.type === "chat.draft") {
      if (e.text) return setLive(e.text);
      const finished = e.final || liveRef.current;
      if (finished) setHandoff((hs) => withHandoff(hs, handoffOf(finished, entriesRef.current.length)));
      setLive("");
      loadTail().catch(() => {});
      return;
    }
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      loadTail().catch(() => {});
    }, 500);
  }), [slug, id, loadTail]);
  useEffect(() => () => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
  }, []);

  // The reply ended: pick up the saved copy; a message Claude never read (Stop) can't arrive any more.
  useEffect(() => {
    endedAt.current = running ? null : Date.now();
    if (running) return;
    setStopping(false);
    if (liveRef.current) {
      const h = handoffOf(liveRef.current, entriesRef.current.length);
      setHandoff((hs) => withHandoff(hs, h));
      setLive("");
    }
    if (!id) return;
    loadTail().then((tail) => {
      if (tail) setPending((ps) => ps.filter((p) => !delivered(tail, p.text) && !p.steer));
    }).catch(() => {});
  }, [running]);

  const entries = page?.entries ?? [];
  entriesRef.current = entries;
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
      loadTail().catch(() => {});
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
    else if (!stickToBottom.current) setJump((j) => (j ? { fresh: true } : j));
    lastGap.current = gapOf(el);
  }, [page, pending, running, live, waitingHandoff]);

  const toBottom = () => {
    const el = scroller.current;
    if (!el) return;
    stickToBottom.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    setJump(null);
  };

  /** Sends the draft, or `given` (Retry) without touching the draft. */
  const send = async (given?: string) => {
    const text = (given ?? draft).trim();
    if (!text || sending || images.uploading) return;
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
      const c = id ? await api.chatSend(slug, id, text) : await api.newChat(slug, text, ai);
      if (!id) onCreated(c);
    } catch (e: any) {
      setPending((ps) => ps.filter((p) => p.text !== text));
      if (given === undefined) setDraft(text);
      const b = accountBlock(e);
      // Try again on a kept block: it is still there, with the same words.
      if (b && given !== undefined && keptBlock) toast(b.error, { tone: "error" });
      else if (b) setBlock({ text, info: b });
      else toast(e.message, { tone: "error" });
    } finally {
      setSending(false);
      composer.current?.focus();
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
    if (!id || !page || page.start === 0) return;
    setLoadingEarlier(true);
    try {
      const r = await api.chatConversation(slug, id, page.start);
      keepOffset.current = scroller.current ? scroller.current.scrollHeight - scroller.current.scrollTop : null;
      setPage((prev) => ({ entries: [...r.entries, ...(prev?.entries ?? [])], start: r.start }));
    } finally {
      setLoadingEarlier(false);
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
    setPage(null);
    loadTail().catch(() => setPage((p) => p ?? { entries: [], start: 0 }));
    composer.current?.focus();
  };
  const undoRewound = (_r: unknown, line: string) => {
    const d = undo?.draft;
    if (d) setDraft((cur) => draftAfterUndo(cur, d.filled, d.before));
    setUndo(null);
    setUndone(line);
    stickToBottom.current = true;
    setPage(null);
    loadTail().catch(() => setPage((p) => p ?? { entries: [], start: 0 }));
  };
  // Fork from here: a new chat that ends before the message, with the message in its box.
  const forkFrom = async (uuid: string) => {
    const r = await api.chatFork(slug, id!, uuid);
    save(browserStore(), draftKey(slug, `chat-${r.id}`), r.text);
    onForked(r.chat);
    return `Forked into "${r.chat.title}". It is open now.`;
  };

  // Message blocks are drawn again only when what they show changes (MemoBlock): the callbacks they hand out read the
  // latest ones through this ref.
  const latest = useRef({ forkFrom, rewound, id });
  latest.current = { forkFrom, rewound, id };
  const loadTool = useCallback((toolUseId: string) => api.chatTool(slug, latest.current.id!, toolUseId), [slug]);
  const toastError = useCallback((m: string) => void toast(m, { tone: "error" }), []);
  // Rewind's "N later messages" for every message in one pass.
  const counts = useMemo(() => laterCounts(entries), [entries]);
  const onScreen = [...waitingHandoff.map((h) => h.text), entries.findLast((e) => e.role === "assistant" && e.kind === "text")?.text ?? ""];
  const activity = chat?.activity && chat.activity !== "Starting…" && !repeats(chat.activity, onScreen) ? chat.activity : null;
  const empty = page !== null && !entries.length && !pending.length && !running && !live;
  // The ring around the avatar of the turn Claude works in.
  useWorkingRing(scroller, running || !!live);
  const closed = !!chat?.ticketId;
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
        {page === null && <div className="muted"><span className="spinner" /> Loading the conversation…</div>}
        {page && page.start > 0 && (
          <button className="btn ghost small load-earlier" onClick={loadEarlier} disabled={loadingEarlier}>
            {loadingEarlier ? "Loading…" : `Load earlier (${page.start} more)`}
          </button>
        )}
        {empty && (
          <div className="qc-empty">
            <p><b>Ask {claude} about this folder.</b> No ticket needed. {claude} can read and change files and run commands here, and knows this board.</p>
            <p className="muted small">Chats are kept: open Past chats to go back to one. Make ticket turns a chat into a ticket.</p>
          </div>
        )}
        {(() => {
          const grouped = group(entries, showBox);
          const isReply = (b: Block) => b.kind === "entry" && b.e.role === "assistant" && !b.e.commandOutput && !!replyText(b.e.text);
          const who = (b: Block) => b.kind !== "entry" ? "claude" : b.e.kind === "board" ? "board" : b.e.role === "user" ? "user" : b.e.commandOutput ? "command" : "claude";
          // A group of steps counts from its last step: a turn's steps merge into one line after its replies.
          const at = (b: Block) => (b.kind === "entry" ? b.e.at : b.items.at(-1)!.at);
          const starts = layoutTurns(grouped.map((b) => ({ speaker: who(b), at: at(b) }))).map((l) => l.start);
          const blocks = mergeTurnSteps(grouped, starts, (gs): Block => ({ kind: "tools", items: gs.flatMap((g) => (g.kind === "entry" ? [] : g.items)) }));
          const layout = layoutTurns(blocks.map((b) => ({ speaker: who(b), at: at(b), reply: isReply(b) })));
          const { stepsLive, workingRow } = liveProgress({
            running, streaming: !!live, lastBlock: grouped.at(-1)?.kind, turnSteps: blocks.at(-1)?.kind === "tools",
            userAfter: false, waitingOn: false, stalled: false,
          });
          const liveActivity = stopping ? "Stopping…" : activity;
          const newest = blocks.findLastIndex(isReply);
          // "Seen by Claude" under the user's newest message once Claude works or answered after it.
          const lastUser = blocks.findLastIndex((b) => who(b) === "user");
          const seenAt = lastUser >= 0 && !pending.length && (running || !!live || blocks.slice(lastUser + 1).some((b) => who(b) === "claude")) ? lastUser : -1;
          // The reply being written and the working row continue Claude's turn when Claude spoke last.
          let tail = blocks.length && layout.length && (blocks.at(-1)!.kind !== "entry" || (blocks.at(-1) as { e: SessionEntry }).e.role === "assistant") ? "claude" : "";
          if (pending.some((p) => !p.steer)) tail = "user";
          const tailStart = () => {
            const start = tail !== "claude";
            tail = "claude";
            return start;
          };
          /** One block (a message, or a run of tool calls with its line). */
          const drawBlock = (b: Block, i: number, l: TurnLayout) => {
            const divider = l.divider && <TimeDivider label={l.divider} />;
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
                  <UserMessage at={e.at} text={e.text} off={actionsOff} onError={toastError} seen={i === seenAt ? claude : undefined}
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
                  <div className="reply-text"><Markdown text={shown()} drafts /></div>
                  {replyText(e.text) && (
                    <ReplyActions text={shown} simpler={id && simplifiable(e) ? simpler.link(e.uuid) : undefined}
                      newest={i === newest} lastOfTurn={l.lastReply} active={simpler.active(e.uuid)} />
                  )}
                  {box}
                </Turn>
              </Fragment>
            );
          };
          return (
            <>
              {blocks.map((b, i) => {
                const l = layout[i];
                const lastTools = b.kind === "tools" && i === blocks.length - 1 ? stepsLive : false;
                // Its "3m ago": the text, not the clock, so old messages aren't drawn again every 30 seconds.
                const at = (b.kind === "tools" ? b.items[0] : b.e).at;
                const base = [slug, id, at ? timeAgo(at) : "", l.start, l.lastReply, l.divider, i === newest];
                // What the block shows that can change besides its entries: it is drawn again only then.
                const deps = b.kind === "tools" ? [...base, running, lastTools, lastTools ? liveActivity : null, ...b.items]
                  : b.e.role === "user" ? [...base, b.e, actionsOff, chat?.title, closed, counts.textAfter[b.index], i === seenAt, claude]
                  : [...base, b.e, simpler.sig(b.e.uuid), ...(b.e.keys || b.e.connect ? [showBox(b.e), chat?.keyCards?.[b.e.uuid], chat?.connectCards?.[b.e.uuid], counts.lastKeys > b.index, counts.lastConnect > b.index] : [])];
                return <MemoBlock key={b.kind === "tools" ? b.items[0].uuid : b.e.uuid} deps={deps} render={() => drawBlock(b, i, l)} />;
              })}
              {pending.filter((p) => !p.steer).map((p, i) => (
                <UserMessage key={i} text={p.text} sending off={null} onError={() => {}}><Markdown text={p.text} /></UserMessage>
              ))}
              {waitingHandoff.map((h) => (
                <Turn key={h.at} start={tailStart()} className="live">
                  {liveView(h.text).text && <div className="reply-text"><Markdown text={liveView(h.text).text} drafts /></div>}
                </Turn>
              ))}
              {live && (
                <Turn start={tailStart()} className="live">
                  <div aria-busy="true">{liveView(live).text && <div className="reply-text writing"><Markdown text={liveView(live).text} drafts /></div>}</div>
                </Turn>
              )}
              <ReplyAnnouncer live={!!live} />
              {workingRow && <WorkingRow start={tailStart()} startedAt={replyStartedAt} activity={liveActivity} />}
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
        {chat?.goneTeammate && !closed && <div className="chat-note">{chat.goneTeammate} isn't on this board anymore. {claude} answers here now.</div>}
        {chat?.error && !chat.accountBlock && !running && !closed && <ErrorTurn error={chat.error} onRetry={() => send(RETRY)} retryDisabled={sending} />}
        {closed && (
          <div className="banner info inline qc-closed" role="status">
            <span>This chat became a ticket. The conversation carries on in the ticket's chat.</span>
            <span className="qc-closed-actions">
              <button className="btn small" onClick={() => onOpenTicket(chat!.ticketId!)}>Open the ticket</button>
              <button className="btn ghost small" onClick={onNew}>New chat</button>
            </span>
          </div>
        )}
        {jump && (
          <button className={`jump-latest${jump.fresh ? " fresh" : ""}`} onClick={toBottom}>
            <ArrowDownIcon size={12} /> {jump.fresh ? "New messages" : "Jump to latest"}
          </button>
        )}
      </div>
      {!closed && undo && !running && (
        <UndoBar info={undo} off={actionsOff} onError={(m) => toast(m, { tone: "error" })} onUndone={undoRewound}
          undo={() => api.chatUndoRewind(slug, id!)} />
      )}
      {!closed && undone && !undo && <UndoneNote line={undone} onClose={() => setUndone(null)} />}
      {!closed && block && (
        <div className="banner inline qc-block" role="alert">
          <span>{block.info.error}</span>
          {block === keptBlock && (
            <button className="btn small" onClick={() => send(block.text)} disabled={sending} title="Goes on where the chat stopped">{sending ? "Trying…" : "Try again"}</button>
          )}
          {block === sendBlock && <button className="icon-btn" onClick={() => setBlock(null)} aria-label="Dismiss"><CloseIcon size={14} /></button>}
        </div>
      )}
      {!closed && makeBar}
      {!closed && (
        <div className="composer">
          {!phone && <KeyHint keys="M" inset className="qc-compose-hint" />}
          <textarea ref={composer} rows={phone ? 1 : 2} value={draft} className={images.dragOver ? "drop-target" : undefined} {...images.handlers}
            placeholder={phone ? (running ? "Add to your question…" : `Message ${claude}`)
              : running ? `Add to your question: ${claude} reads it at its next step…` : `Ask ${claude} about this folder… (Enter sends)`}
            aria-label={`Message to ${claude}`} aria-describedby={images.error ? "qc-attach-error" : undefined}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (enterSends(e)) {
                e.preventDefault();
                send();
              }
            }} />
          <AttachmentChips text={draft} images={images} />
          {images.error && <div className="form-error" id="qc-attach-error" role="alert">{images.error}</div>}
          {phone ? (
            // Phones: the ticket chat's one-row box (styles.css, ".chat > .composer"): the round + (Photo, File) left of the
            // text, the memory ring from 80% and the round Send/Stop on its right.
            <div className="composer-foot one-row">
              <ImagePickButton images={images} target={composer} merged />
              {chat && claudeAi && <ContextChip slug={slug} kind="chat" id={chat.id} ai={claude} quietBelow={80} />}
              <span className="composer-actions">
                <SendOrStop running={running} hasDraft={!!draft.trim()} stopping={stopping} onStop={stop} onSend={() => send()}
                  sendOff={sending} uploading={images.uploading} />
              </span>
            </div>
          ) : (
            // Attach on the left, like the ticket's box.
            <div className="composer-foot one-row">
              <ImagePickButton images={images} target={composer} />
              <span className="composer-meta">
                {chat && claudeAi && <ContextChip slug={slug} kind="chat" id={chat.id} ai={claude} />}
                <span className="muted small composer-hint">
                  <span className="composer-keys">Enter to send · Shift+Enter for a new line</span>
                </span>
              </span>
              <span className="composer-actions">
                <SendOrStop running={running} hasDraft={!!draft.trim()} stopping={stopping} onStop={stop} onSend={() => send()}
                  sendOff={sending} uploading={images.uploading} keyHint={<KeyHint keys="↵" />} />
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
