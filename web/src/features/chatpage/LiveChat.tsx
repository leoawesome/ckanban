// The chat as it goes on: what was said, the reply being written, and the message box. It is the ticket chat's look and
// parts (features/chat) over the Chat page's own address, which also carries the board's lines.
import { NeedsPill } from "./TicketsLine";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CloseIcon } from "../../components/icons";
import { KeyHint } from "../../components/KeyHint";
import { toast } from "../../components/toast";
import { useChatFollow } from "../../hooks/useChatFollow";
import { useSettled } from "../board/useShareIn";
import { useBox, pending as pendingPart, MOVE_SHARE, RETRY_SHARE, boxAt, writeBox } from "../board/sharedDraft";
import { uploadTokens } from "../../lib/attachText";
import { onTouch, usedLately } from "../../app/newVersion";
import { api, subscribe, type ChatFresh, type ChatSaid, type PageChat, type PageTicket, type QuickChat } from "../../lib/api";
import { autoGrowWide, growRoom, onRoomChange } from "../../lib/autoGrow";
import { draftKey } from "../../lib/drafts";
import { enterSends, isTouch } from "../../lib/enterSends";
import { useImagePaste } from "../../lib/imagePaste";
import { expired, handoff as handoffOf, liveView, repeats, saved, withHandoff, type Handoff } from "../../lib/liveReply";
import { norm } from "../../lib/pendingBubbles";
import { AskAbout, useMessageBox } from "../chat/AskAbout";
import { ChatComposer } from "../chat/ChatComposer";
import { gapOf } from "../chat/chatFollow";
import { ErrorTurn, ReplyAnnouncer, Turn, useWorkingRing, WorkingRow } from "../chat/ConvTurn";
import { JumpLatest } from "../chat/JumpLatest";
import { UserMessage } from "../chat/MessageActions";
import { QuickReplies } from "../chat/QuickReplies";
import { quickReplies } from "../chat/quickReplyRules";
import { signInError } from "../board/cardState";
import { checkAnswer, SendRecovery, useSendRecovery, type Failure } from "../chat/SendRecovery";
import { Markdown } from "../chat/Transcript";
import { accountBlock, type Unsent } from "../quickchat/accountBlock";
import { useListed, useOpenReplies } from "./answers";
import { ChatEntries, Queued, Words } from "./ChatEntries";
import { chatRows, firstNews, isNews, newReply, sinceFresh, splitReplies } from "./chatRows";
import { COMMAND, FreshWaits, UndoFresh, useClearPicker, WhatsNext } from "./FreshStart";
import { Marks } from "./Marks";
import { useChatSends } from "./useChatSends";
import { useAtPicker } from "./useAtPicker";
import { useHeldWords, useRefusal } from "./heldWords";
import { MateFace } from "./TicketRows";
import { useCovered } from "../../hooks/useCovered";
import { useAside } from "./useAside";
import type { PageChatData } from "./usePageChat";
import type { ChatPlace, TicketToOpen } from "./place";
import { useAsks } from "./useAsks";
import { questionKey, useQuestionList } from "./useQuestions";

/** Why a reply was cut off, from the chat's `error`. The sign-in words are Claude's own; the strip on top has the button. */
const cutWords = (error: string, claude: boolean) =>
  claude && signInError(error) ? "Claude is signed out. Sign in, then press Retry." : `This reply was cut off: ${error.trim().split("\n")[0].slice(0, 240)}`;

/** The board's sentence with its `commands` set as code. */
const withCode = (text: string) => text.split("`").map((t, i) => (i % 2 ? <code key={i}>{t}</code> : t));

const HANDOFF_RETRY_MS = 500;
/** A read that takes longer than this no longer holds up the next one. */
const READ_LOST_MS = 10_000;
/** This close to the top, the messages above come by themselves. */
const OLDER_AT = 240;
/** Closer to the end than this, the user has read what came last. */
const AT_END = 60;

/** News counts as read only so long after somebody used the window: a computer left open doesn't read it for him. */
const READS_MS = 120_000;
/** So shortly after one reply followed another, Stop means the one before: that is the one he saw. */
const JUST_ENDED_MS = 800;
/** The board's words for a suggested answer that came too late (`CHANGED` in quickchat/service/page.rs). */
const TOO_LATE = "This question was answered or has changed. Your answer was not sent.";

/** For this long after a tap or a key in a question, the chat doesn't move it. */
const IN_FORM_MS = 30_000;
/** How long a shown message stays marked. */
const SPOT_MS = 4000;

/** A message on its way: `known`, the entries there were, so an older message with the same words isn't taken for it. */
interface Pending { id: number; text: string; queued: boolean; sent: boolean; known: Set<string> }
let seq = 0;

function useRounds(covered: boolean): number {
  const n = useRef({ covered, rounds: 0 });
  if (n.current.covered !== covered) n.current = { covered, rounds: n.current.rounds + (covered ? 0 : 1) };
  return n.current.rounds;
}

export function LiveChat({ chat, home, data, newFrom, phone, covered, current, onOpenTicket, asks, onAsked, onAsks, onChange, freshen, spot, onSpotEnd }: {
  chat: PageChat;
  home: string;
  data: PageChatData;
  /** The user's last look before this visit: the "New" line stands over the first news after it. */
  newFrom: string | null;
  phone: boolean;
  covered: boolean;
  current: string | null;
  onOpenTicket: (t: TicketToOpen) => void;
  asks?: ChatPlace["asks"];
  onAsked: () => void;
  onAsks: (bot: string, t: TicketToOpen) => void;
  onChange: () => void;
  /** "Start fresh" in the ⋯ menu: called from there. */
  freshen: { current: () => void };
  /** The message to show and mark for a moment: a teammate's saved question was pressed in the list. */
  spot?: { uuid: string; form?: boolean } | null;
  onSpotEnd?: () => void;
}) {
  const { bot, label } = chat;
  const { view, failed, older, reload, reads: readNo, loadOlder } = data;
  const live = view?.chat ?? null;
  const running = view ? !!live?.running : chat.running;
  const entries = useMemo(() => view?.entries ?? [], [view?.entries]);
  /** The line whose older messages show ("Show earlier messages"). The next fresh start hides them again. */
  const [opened, setOpened] = useState<string | null>(null);
  const { shown: onPage, line, behind, below } = useMemo(() => {
    const now = sinceFresh(entries, false);
    return now.line && now.line.id === opened ? sinceFresh(entries, true) : now;
  }, [entries, opened]);
  const earlier = !!line && line.id === opened;
  /** Older pages come by themselves, unless a line hides them. */
  const more = !line || earlier;
  const key = draftKey(home, `chatpage-${bot}`);
  const box = useBox(key);
  const { v: draft, set: setDraft } = box;
  const mark = box.marks?.at(-1);
  const retry = box.marks?.find(m => m.failed);
  const settled = useSettled(!!mark, mark?.id);
  const composer = useRef<HTMLTextAreaElement>(null);
  useMessageBox({ box: composer, setDraft });
  const failedTokens = retry ? new Set(box.marks?.flatMap(m => m.failed ? m.parts.filter(pendingPart).map(p => p.token) : [])) : undefined;
  const images = useImagePaste(setDraft, "inline", { key, text: draft, target: composer, failed: failedTokens, resumable: box.marks?.flatMap(m => m.parts.map(p => p.token)) });
  const [pending, setPending] = useState<Pending[]>([]);
  const [block, setBlock] = useState<(Unsent & { inBox?: boolean }) | null>(null);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const sendingNow = useRef(false);
  const recovery = useSendRecovery(key, draft, true);
  /** A suggested answer put in the box to change (Edit), and the reply it stood under: sent as it was, it isn't typed.
   *  Forgotten once the box is empty: the same words typed later are his own. */
  const suggested = useRef<{ text: string; answers?: string }>({ text: "" });
  useEffect(() => { if (!draft) suggested.current = { text: "" }; }, [draft]);

  // The reply being written, and a finished one until its saved copy is there.
  const [stream, setStream] = useState("");
  const streamNow = useRef("");
  streamNow.current = stream;
  const [handoff, setHandoff] = useState<Handoff[]>([]);
  const said = useMemo(() => entries.flatMap((e) => (e.kind === "reply" ? [...(e.said ?? []).map((m) => m.text), ...(e.text !== null ? [e.text] : [])].map((t) => ({ role: "assistant" as const, kind: "text", text: splitReplies(t).text })) : [])), [entries]);
  const saidNow = useRef(said);
  saidNow.current = said;
  const finish = useCallback((text: string) => {
    if (text) setHandoff((hs) => withHandoff(hs, handoffOf(text, saidNow.current.length)));
    setStream("");
  }, []);
  useEffect(() => subscribe((e) => {
    if (e.type !== "chat.draft" || e.profile !== home || e.id !== `home${bot}`) return;
    if (e.text) return setStream(e.text);
    finish(e.final || streamNow.current);
    void reload();
  }), [home, bot, reload, finish]);

  const [startedAt, setStartedAt] = useState<string | null>(running ? live?.updatedAt ?? null : null);
  const endedAt = useRef<number | null>(running ? null : Date.now());
  /** The last read begun when the reply ended: only a later one can show that its saved copy isn't there. */
  const endedRead = useRef(readNo.current.begun);
  const was = useRef(running);
  useEffect(() => {
    const ended = was.current && !running;
    was.current = running;
    endedAt.current = running ? null : Date.now();
    endedRead.current = readNo.current.begun;
    setStartedAt(running ? (s) => s ?? new Date().toISOString() : null);
    if (running) return;
    setStopping(false);
    finish(streamNow.current);
    if (ended) void reload();
  }, [running, reload, readNo, finish]);
  // Which reply Stop means: when one follows another right away, for a moment still the one before.
  const reply = running ? live?.reply : undefined;
  /** `shown`: when the messages on screen were read after the change (0: not yet); until then he sees the one before. */
  /** When the reply before this one gave way to it: its unsaved messages wait no longer than after a run's end. */
  const followed = useRef(0);
  const seen = useRef<{ now?: string; before?: string; shown: number; ended: number }>({ shown: 0, ended: 0 });
  useLayoutEffect(() => {
    if (!reply) return;
    const s = seen.current;
    if (s.now !== reply) {
      seen.current = { now: reply, before: s.now && Date.now() - s.ended < JUST_ENDED_MS ? s.now : undefined, shown: 0, ended: 0 };
      // The one he stopped has ended: the next in line isn't stopping.
      setStopping(false);
      // One reply right after another: "Thinking" counts from now.
      if (s.now) { setStartedAt(new Date().toISOString()); followed.current = Date.now(); }
    }
    return () => { seen.current.ended = Date.now(); };
  }, [reply]);
  useLayoutEffect(() => { seen.current.shown ||= Date.now(); }, [entries]);

  const waiting = useMemo(() => handoff.filter((h) => !saved(said, h)), [handoff, said]);
  useEffect(() => { if (waiting.length !== handoff.length) setHandoff(waiting); }, [waiting, handoff]);
  const handingOff = handoff.length > 0;
  useEffect(() => {
    if (!handingOff) return;
    // One at a time: a browser allows only a few requests at once, and Send needs one too.
    let going = 0;
    const timer = setInterval(() => {
      const at = Date.now();
      // While the reply goes on its messages stay, however long it takes: they are saved only with its answer.
      const over = (h: Handoff) => endedAt.current === null ? h.at < followed.current && expired(h, at, followed.current)
        : expired(h, at, endedAt.current) && readNo.current.applied > endedRead.current;
      setHandoff((hs) => (hs.some(over) ? hs.filter((h) => !over(h)) : hs));
      if (going && at - going < READ_LOST_MS) return;
      going = at;
      void reload().finally(() => { if (going === at) going = 0; });
    }, HANDOFF_RETRY_MS);
    return () => clearInterval(timer);
  }, [handingOff, reload, readNo]);

  // Sent messages leave as soon as the chat has them.
  const shown = useMemo(() => {
    const taken = new Set<string>();
    return pending.filter((p) => {
      const e = entries.find((x) => x.kind === "user" && !p.known.has(x.uuid) && !taken.has(x.uuid) && norm(x.text) === norm(p.text));
      if (e) taken.add(e.uuid);
      return !e;
    });
  }, [pending, entries]);
  useEffect(() => { if (shown.length !== pending.length) setPending(shown); }, [shown, pending]);

  const scroller = useRef<HTMLDivElement>(null);
  /** Under the last row stands nothing that is newer than its question. */
  const askLast = useRef(false);
  /** An open form with nothing of the user's under it: the chat follows its end no further than the form's top, as a ticket's. */
  const formLast = useRef(false);
  const openForm = () => [...(scroller.current?.querySelectorAll<HTMLElement>(".qcard:not(.answered)") ?? [])].filter((f) => !f.closest(".tk")).at(-1);
  /** The question he works in (its row): what comes in below it doesn't move it away. */
  const inForm = useRef<{ row: HTMLElement; at: number } | null>(null);
  const touch = (e: { target: EventTarget }) => {
    const row = (e.target as Element).closest<HTMLElement>(".tk.asking, .qcard:not(.answered)");
    if (row) inForm.current = { row, at: Date.now() };
  };
  /** How much of the log's bottom lies behind the message box and what stands over it. */
  const under = useRef(0);
  const { stickToBottom, lastGap, pressing, noteScroll, endOf, resized } = useChatFollow(scroller, () => {}, () => {
    const el = scroller.current;
    const mine = inForm.current;
    if (mine && el?.contains(mine.row) && mine.row.matches(".asking, .qcard:not(.answered)") && (mine.row.contains(document.activeElement) || Date.now() - mine.at < IN_FORM_MS)) return mine.row;
    const form = formLast.current ? openForm() : undefined;
    if (form) return form;
    return askLast.current ? [...el?.querySelectorAll(".turn") ?? []].at(-1)?.querySelector<HTMLElement>(".tk.asking") ?? undefined : undefined;
  }, under);
  const over = useRef<HTMLDivElement>(null);
  const covers = useCovered(over, under, resized);
  /** Without the room kept free for the box, which can change between two looks. */
  const tall = (el: HTMLElement) => el.scrollHeight - under.current;
  const [typing, setTyping] = useState(false);
  const [jump, setJump] = useState<{ fresh: boolean } | null>(null);
  const [atEnd, setAtEnd] = useState(true);
  /** Where the log stood, to keep the same line in place when older messages come in above it. */
  const stood = useRef({ first: "", last: "", height: 0, top: 0 });
  // A teammate's question to this one is no news, nor is a ticket that asks in another's chat: they say nothing at the arrow.
  const last = entries.findLast((e) => e.kind !== "asked" && (e.kind !== "news" || isNews(e)));
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const first = onPage[0]?.uuid ?? "";
    const { first: before, last: end, height, top } = stood.current;
    if (before && first !== before && onPage.some((e) => e.uuid === before)) el.scrollTop = tall(el) - height + top;
    else if (stickToBottom.current && !pressing.current) {
      el.scrollTop = endOf(el);
      // Held at a question, the new lines are below the window.
      if (end && last && last.uuid !== end && gapOf(el) > AT_END) setJump({ fresh: true });
    }
    else if (end && last && (last.uuid !== end || stream)) setJump({ fresh: true });
    lastGap.current = Math.max(0, endOf(el) - el.scrollTop);
    stood.current = { first, last: last?.uuid ?? "", height: tall(el), top: el.scrollTop };
  }, [onPage, shown, running, stream, waiting]);
  // A first page that doesn't fill the log has nothing to scroll: the messages above come at once.
  useEffect(() => {
    const el = scroller.current;
    if (el && more && view?.older && older === "idle" && el.clientHeight > 0 && el.scrollHeight <= el.clientHeight + OLDER_AT) loadOlder();
  }, [view, older, loadOlder, more]);
  /** Shown: the line stays in sight, with the messages above it. Hidden: back at the end. */
  const toLine = useRef(false);
  const showEarlier = (on: boolean) => {
    toLine.current = on;
    stickToBottom.current = !on;
    setOpened(on ? line!.id : null);
  };
  useLayoutEffect(() => {
    if (!toLine.current) return;
    toLine.current = false;
    scroller.current?.querySelector(`[data-entry="${CSS.escape(line?.uuid ?? "")}"]`)?.scrollIntoView({ block: "center" });
  }, [earlier]);
  const hidden = useMemo(() => new Set(earlier ? [] : behind.flatMap((e) => (e.kind === "news" ? [e] : e.kind === "reply" ? e.tickets : []).map((t) => `${t.board}/${t.ticketId}`))
    .filter((k) => !below.some((e) => (e.kind === "news" && k === `${e.board}/${e.ticketId}`) || (e.kind === "reply" && e.tickets.some((t) => k === `${t.board}/${t.ticketId}`))))), [behind, below, earlier]);
  useAsks({ asks, behind: hidden, reveal: () => { stickToBottom.current = false; setOpened(line!.id); }, scroller, view, older, loadOlder, stick: stickToBottom, onThere: onAsked, onMissing: (t) => { onAsked(); onOpenTicket({ ...t, asked: true }); } });
  useLayoutEffect(() => {
    if (!spot) return;
    const entry = scroller.current?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(spot.uuid)}"]`);
    const el = (spot.form && openForm()) || entry;
    if (el) {
      stickToBottom.current = false;
      // A long reply shows from its top.
      el.scrollIntoView({ block: el.offsetHeight > (scroller.current!.clientHeight - under.current) / 2 ? "start" : "center" });
      el.tabIndex = -1;
      el.focus({ preventScroll: true });
    }
    const end = setTimeout(() => onSpotEnd?.(), SPOT_MS);
    return () => clearTimeout(end);
  }, [spot]);
  const toBottom = () => {
    const el = scroller.current;
    if (!el) return;
    stickToBottom.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    setJump(null);
  };
  /** Counts the tickets that lay over the chat: its questions then read again what was picked there. */
  const round = useRounds(covered);
  useLayoutEffect(() => {
    const grow = () => autoGrowWide(composer.current, phone, 8, growRoom(composer.current, phone));
    grow();
    return onRoomChange(grow);
  }, [draft, phone]);

  // The user has the chat in front of them, at its end: its lines count no more, and its reply isn't new.
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const on = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  const reads = visible && atEnd && !covered && !!view;
  const unseen = chat.fresh > 0 || newReply(chat);
  useEffect(() => {
    if (!reads || !unseen) return;
    const mark = () => { off(); api.seenPageChat(bot).catch(() => {}); };
    const off = onTouch(mark);
    if (usedLately(READS_MS)) mark();
    return off;
    // A second reply may come before the board has noted the look at the first.
  }, [reads, unseen, chat.fresh, chat.last?.at, bot]);

  /** `/clear`, at once: there is Undo. While a reply is being written it waits its turn. */
  const startFresh = async () => {
    if (sendingNow.current) return;
    sendingNow.current = true;
    const before = draft;
    if (picker.open || draft.trim() === COMMAND) setDraft("");
    setSending(true);
    try {
      const r = await api.freshPageChat(bot);
      if (r.done === "nothing") toast("There is nothing to clear yet.");
      stickToBottom.current = true;
      setBlock(null);
      await reload();
    } catch (e: any) {
      setDraft((now) => now || before);
      toast(e.message, { tone: "error" });
    } finally {
      sendingNow.current = false;
      setSending(false);
      if (!isTouch()) composer.current?.focus();
    }
  };
  const picker = useClearPicker(draft, () => void startFresh());
  const at = useAtPicker({ home, bot, box: composer, draft, setDraft });
  freshen.current = () => void startFresh();
  /** Sends the box, `given` (a tapped answer, Retry) without touching it, or a cut-off reply's question again (`token`). */
  const send = async (o: { given?: string; retry?: Failure; token?: string; tapped?: boolean; answers?: string } = {}) => {
    if (!settled || !box.current()) return;
    if (o.given === undefined && !o.token && (picker.open || draft.trim() === COMMAND)) return startFresh();
    const text = (o.given ?? (o.token ? "" : draft)).trim();
    if (sendingNow.current || stopping) return;
    if (!o.token && (!text || uploadTokens(text).length || (!o.tapped && (images.uploading || images.interrupted)))) return;
    const fromBox = o.given === undefined && !o.token;
    const was = suggested.current;
    // The board keeps with the message whether the user typed it, so an AI's suggestion isn't taken for their own words.
    const typed = o.retry ? !!o.retry.mode.typed : fromBox && text !== suggested.current.text;
    // An AI's suggestion names the reply it answers: the board refuses it once he has written anything newer.
    const answers = o.retry ? o.retry.mode.answers : fromBox && !typed ? suggested.current.answers : o.answers;
    const attempt = o.token ? undefined : recovery.start(text, { typed, answers }, o.retry);
    if (o.retry && !attempt) return;
    sendingNow.current = true;
    images.clearError();
    inForm.current = null;
    stickToBottom.current = true;
    const id = ++seq;
    const before = draft;
    if (!o.token) setPending((ps) => [...ps, { id, text, queued: running, sent: false, known: new Set(entries.map((e) => e.uuid)) }]);
    if (fromBox) setDraft("");
    setSending(true);
    setBlock(null);
    const gone = () => setPending((ps) => ps.filter((p) => p.id !== id));
    try {
      const r = await api.sendPageChat(bot, o.token ? { retry: o.token } : { text, typed, answers, requestId: attempt?.requestId }, attempt?.signal);
      if (!("id" in r) && r.accountBlock) throw Object.assign(new Error(r.accountBlock.error), { status: 409, body: r.accountBlock });
      checkAnswer(r as QuickChat);
      attempt?.success();
      // It went in before, and nothing is ever taken out of this chat: it stands there already, among the ones `known`.
      if ("sentBefore" in r && r.sentBefore) gone();
      else setPending((ps) => ps.map((p) => (p.id === id ? { ...p, sent: true } : p)));
      void reload();
    } catch (e: any) {
      gone();
      const b = accountBlock(e);
      const late = !!answers && e.status === 409 && e.message === TOO_LATE;
      const inStrip = !!attempt && !attempt.fail(b ? { status: e.status, message: b.error, body: e.body } : e, fromBox ? () => { suggested.current = was; if (!boxAt(key).v) writeBox(key, { v: before, marks: box.marks }); } : undefined);
      if (inStrip && !late) return;
      if (late) {
        if (inStrip) attempt.giveUp();
        // Back in the box he can send the words all the same, now that he knows.
        else if (fromBox) suggested.current = { text };
        void reload();
      }
      setBlock({ text, info: b ?? { error: e.message }, inBox: fromBox });
    } finally {
      sendingNow.current = false;
      setSending(false);
      // On a touch screen this would open the keyboard again. In a narrow window a tapped answer leaves the cursor alone too.
      if (document.activeElement === document.body && !isTouch() && !(phone && !fromBox)) composer.current?.focus();
    }
  };
  const stop = () => {
    const s = seen.current;
    const named = reply && s.before && (!s.shown || Date.now() - s.shown < JUST_ENDED_MS) ? s.before : reply;
    setStopping(true);
    api.stopPageChat(bot, named).then(async (r) => {
      if (r.stopped !== false) return;
      // Told so, he means the next one from now on.
      seen.current.before = undefined;
      const now = await reload();
      setStopping(false);
      if (now ? now.chat?.running : was.current) toast("That reply had just ended. Press Stop again to stop the next one.");
    }).catch((e) => { setStopping(false); toast(e.message, { tone: "error" }); });
  };

  const kept: Unsent | null = live?.accountBlock && !running ? { text: live.accountBlock.unsent, info: live.accountBlock } : null;
  // At a usage limit the board goes on by itself: then nothing was cut off for the user, it only waits.
  const queued = entries.filter((e) => (e.kind === "user" || e.kind === "fresh") && !!e.queued) as (ChatSaid | ChatFresh)[];
  const held = useHeldWords(kept, chat.runsOn, queued.filter((e) => e.kind === "user").length);
  const goesOn = held.goesOn;
  const waitsFor = kept ? held.when : undefined;
  // What waits for this reply stands under it, also after the server has it.
  const { rows, dropped } = useMemo(() => {
    const shownNow = onPage.filter((e) => !((e.kind === "user" || e.kind === "fresh") && e.queued));
    const end = shownNow.findLast((e) => e.kind === "user" || e.kind === "reply");
    // A reply that only waits and did nothing yet has no row.
    const empty = goesOn && end?.kind === "reply" && end.incomplete && !end.tickets.length && !end.saved && !end.steps?.length && !end.cards?.length ? end : null;
    return { rows: chatRows(shownNow.filter((e) => e !== empty), undefined, firstNews(entries, newFrom, !view?.older)), dropped: !!empty };
  }, [onPage, entries, goesOn, newFrom, view?.older]);
  const lastRow = rows.at(-1);
  // The board's news and reminders after a reply that was cut off don't take its Retry away.
  const lastSaid = rows.slice(rows.findLastIndex((r) => r.kind === "fresh") + 1).findLast((r) => r.kind === "user" || r.kind === "reply");
  const cutOff = below.findLast((e) => (e.kind === "user" && !e.queued) || e.kind === "reply");
  const token = cutOff?.kind === "reply" && cutOff.incomplete ? cutOff.retry ?? null : null;
  const streaming = !!stream || waiting.length > 0;
  const busy = running || stopping || sending || streaming || shown.length > 0 || !!recovery.failure;
  // They belong to the teammate's newest reply: news and reminders below it don't take them away, his message does.
  const openCard = lastSaid?.kind === "reply" && !!lastSaid.e.cards?.some((c) => c.ask);
  const asked = lastSaid?.kind === "reply" && lastSaid.e.text && !openCard ? lastSaid : null;
  const open = useOpenReplies(asked?.e.text ? splitReplies(asked.e.text).replies : [], asked?.at ?? "", rows.flatMap((r) => r.tickets),
    new Set(asked ? rows.slice(rows.indexOf(asked) + 1).flatMap((r) => r.tickets.map((t) => t.key)) : []), view?.tickets ?? {});
  // Its question is open in the list: it stands on the page once, also when a later reply offers its choices again.
  const listed = useListed(), inList = useQuestionList().list.find((q) => questionKey(q) === listed);
  const replies = quickReplies({ replies: !inList ? open : inList.reply === asked?.e.uuid ? [] : open.filter((r) => !inList.choices.includes(r)), later: [], old: false, busy });
  const edit = (words: string) => {
    suggested.current = { text: words.trim(), answers: asked?.e.uuid };
    setDraft(words);
    requestAnimationFrame(() => { composer.current?.focus(); composer.current?.setSelectionRange(words.length, words.length); });
  };
  const refusal = useRefusal(block, kept, chat.runsOn, draft);
  useEffect(() => { if (refusal.gone) setBlock(null); }, [refusal.gone]);
  const notice = refusal.held ? kept : (refusal.gone ? null : block) ?? kept;
  // One button for one thing: with the notice's "Try again" on screen the reply has none.
  const again = !!kept && notice === kept;
  const activity = live?.activity && live.activity !== "Starting…" && !repeats(live.activity, [...waiting.map((h) => h.text), said.at(-1)?.text ?? ""]) ? live.activity : null;
  // A reply after the board's news gets its name line too, as it has once it is saved.
  const afterUser = lastRow?.kind !== "reply" || shown.some((p) => !p.queued);
  formLast.current = openCard && !shown.length && !queued.length;
  askLast.current = !shown.length && !queued.length && !running && !streaming;
  /** The fresh start that can still be taken back. */
  const undoable = view?.line?.undo && !queued.length && !shown.length ? view.line.id : null;
  const sends = useChatSends({ home, chat, cards: view?.sends, rows, whole: !view?.older && (!line || earlier), ready: !!view, running });
  /** An answer to a saved question stays as it was given. */
  const changing = (e: ChatSaid) => {
    if (e.answered || e.form) return {};
    const id = e.uuid.slice(bot.length + 1);
    return {
      change: (text: string) => api.changeWaiting(bot, id, text).then(() => void reload()),
      back: () => api.takeBackWaiting(bot, id).then((r) => { setDraft((now) => (now.trim() ? now : r.text)); void reload(); }),
    };
  };
  const aside = useAside(scroller, jump && (jump.fresh ? "new" : "arrow"), rows, covers);
  useWorkingRing(scroller, running || !!stream);

  return (
    <div className="chat ticket-chat floats" {...images.zone}>
      <div className="chat-log" ref={scroller} data-conversation={rows.length ? "" : undefined} role="log" aria-live="off" aria-label={`Chat with ${label}`} tabIndex={0} onPointerDownCapture={touch} onKeyDownCapture={touch}
        onScroll={(e) => {
          const el = e.currentTarget;
          noteScroll(el);
          const gap = gapOf(el);
          stood.current.height = tall(el);
          stood.current.top = el.scrollTop;
          setAtEnd(gap < AT_END);
          if (gap < AT_END) setJump(null);
          else if (gap > OLDER_AT) setJump((j) => j ?? { fresh: false });
          if (el.scrollTop < OLDER_AT && older === "idle" && more) loadOlder();
        }}>
        {!view && !failed && <div className="muted" role="status"><span className="spinner" /> Loading the chat…</div>}
        {more && view?.older && (
          <div className="load-earlier" role="status">
            {older === "failed" ? <><span className="small">Couldn't load older messages. </span><button type="button" className="btn ghost small" onClick={loadOlder}>Retry</button></>
              : <span className="muted small">{older === "loading" ? "Loading older messages…" : ""}</span>}
          </div>
        )}
        {view && !line && !entries.some((e) => e.kind !== "asked") && !shown.length && !running && !streaming && (
          <div className="chatp-empty">
            <MateFace who={bot} size={64} />
            <b>{chat.does ? `Give ${label} something to do` : `Tell ${label} what it looks after`}</b>
            <p>{chat.does ? "It hands the work" : "It keeps that in mind, gives the work"} to tickets on any board, and tells you here when one needs you.</p>
          </div>
        )}
        <ChatEntries rows={rows} home={home} onPressed={() => void reload()} before={sends} tickets={view?.tickets ?? {}} current={current} round={round} hit={spot?.uuid} who={chat} onOpenTicket={onOpenTicket} onAsks={onAsks} onChange={onChange}
          cut={goesOn && !dropped ? null : live?.error && !kept && !running ? cutWords(live.error, chat.runsOn.ai === "claude") : undefined}
          retry={token && !again ? { run: (t) => void send({ token: t }), off: busy } : undefined}
          line={line ? { id: line.id, label, earlier, onEarlier: showEarlier } : undefined}
          visits={{ bot, label, live: view?.trips ?? [], onPressed: () => void reload() }}
          seen={(running || streaming) && lastRow?.kind === "user" && !shown.length ? label : undefined}
          under={replies.length > 0 && <Turn start={false} avatar={null} className="no-av">
            <QuickReplies replies={replies} onTap={(t) => void send({ given: t, tapped: true, answers: asked?.e.uuid })} onEdit={edit} />
          </Turn>} />
        {sends(rows.length)}
        {line && !earlier && !below.length && !shown.length && !running && !streaming && <WhatsNext bot={bot} />}
        {shown.filter((p) => !p.queued).map((p) => (
          <UserMessage key={p.id} text={p.text} sending={!(p.sent && running)} seen={p.sent && running ? label : undefined} off={null} onError={() => {}}><Markdown text={p.text} /></UserMessage>
        ))}
        {waiting.map((h, i) => <Turn key={h.at} start={afterUser && !i} className="live">{liveView(h.text).text && <Words text={liveView(h.text).text} />}</Turn>)}
        {stream && <Turn start={afterUser && !waiting.length} className="live"><div aria-busy="true">{liveView(stream).text && <Words text={liveView(stream).text} writing />}</div></Turn>}
        <ReplyAnnouncer live={!!stream} />
        {running && !stream && <WorkingRow start={afterUser && !waiting.length} startedAt={startedAt} activity={stopping ? "Stopping…" : activity} />}
        {queued.map((e) => e.kind === "fresh" ? <FreshWaits key={e.uuid} waitsFor={waitsFor} /> : <Queued key={e.uuid} text={e.text} entry={e.uuid} answered={e.answered} waitsFor={waitsFor} {...changing(e)} />)}
        {shown.filter((p) => p.queued).map((p) => <Queued key={p.id} text={p.text} waitsFor={waitsFor} />)}
        {live?.error && !live.accountBlock && !running && !token && <ErrorTurn error={live.error} />}
      </div>
      {!phone && <Marks log={scroller} rows={rows} covers={covers} onJump={() => { stickToBottom.current = false; }} />}
      <div className="chat-over" ref={over}>
      <div className={`chat-jump${aside ? " aside" : ""}`}>{jump && <JumpLatest fresh={jump.fresh} onClick={toBottom} />}
        {phone && !typing && !undoable && !picker.open && !at.popup && <NeedsPill />}
        <AskAbout log={scroller} box={composer} setDraft={setDraft} /></div>
      {failed && (
        <div className="banner warn inline recovery qc-read-error" role="status">
          <span>{view ? "Couldn't refresh messages." : "Couldn't load messages."}</span>
          <button type="button" className="btn small" onMouseDown={(e) => e.preventDefault()} onClick={() => void reload()}>Retry</button>
        </div>
      )}
      {notice && (
        <div className="banner inline qc-block send-recovery" role="alert">
          <span>{withCode(again ? held.text + refusal.more : notice.info.error)}</span>
          {again && (token || kept!.text) && (
            <button type="button" className="btn small" disabled={sending} title="Goes on where the chat stopped"
              onClick={() => void send(token ? { token } : { given: kept!.text })}>{sending ? "Trying…" : "Try again"}</button>
          )}
          {notice === block && <button type="button" className="icon-btn" onClick={() => setBlock(null)} aria-label="Dismiss"><CloseIcon size={14} /></button>}
        </div>
      )}
      <SendRecovery failure={recovery.failure} others={recovery.others} retry={() => void send({ given: recovery.failure?.text, retry: recovery.failure })}
        dismiss={recovery.dismiss} focus={() => { if (!isTouch()) composer.current?.focus(); }} disabled={sending || stopping || images.uploading || images.interrupted} />
      {undoable && <UndoFresh key={undoable} bot={bot} id={undoable} onDone={reload} />}
      <ChatComposer speechDraft={setDraft} pickers={<>{picker.list(label)}{at.popup}
        {mark && <div className="shared-for"><span>Shared, for <b>{label}</b></span>
          {retry && <button type="button" className="btn" disabled={!settled} onClick={() => window.dispatchEvent(new CustomEvent(RETRY_SHARE, { detail: retry.id }))}>Try again</button>}
          <button type="button" className="btn" disabled={!settled || images.uploading || !!retry || sending}
            onClick={() => window.dispatchEvent(new CustomEvent(MOVE_SHARE, { detail: { key, bot, id: mark.id, text: draft } }))}>Change</button>
        </div>}</>} extra={at.extra} phone={phone} target={composer} images={images} draft={draft} setDraft={setDraft}
        running={running} stopping={stopping} onStop={stop} onSend={() => { if (isTouch()) composer.current?.blur(); void send(); }} sendOff={sending} settling={!settled} context={null}
        hint={<KeyHint keys="C" inset className="qc-compose-hint" />}
        field={{
          placeholder: `Message ${label}`,
          "aria-label": `Message to ${label}`,
          ...(picker.aria ?? at.aria ?? {}),
          ...at.handlers,
          onFocus: () => setTyping(true),
          onBlur: () => { at.handlers.onBlur(); setTyping(false); },
          onKeyDown: (e) => {
            if (picker.onKeyDown(e) || at.onKeyDown(e)) return;
            if (!enterSends(e)) return;
            e.preventDefault();
            void send();
          },
        }} />
      </div>
    </div>
  );
}
