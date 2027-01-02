import { onThisMac } from "../../lib/links";
import { editNote, imageNote, markdownOf } from "../../lib/imageLabels";
import type { PickedMention } from "../../lib/api/types/guests";
import { authorName, useOwnerName } from "../../hooks/botNames";
import { SendRecovery } from "./SendRecovery";
import { Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { CarriedOn, DeskEvent, MeetingEvent, UndoneTurn } from "./DeskEvents";
import type { ChatNeed } from "../ticket/TicketDesk";
import { at as clockAt, boxWords, deskView, deskWho } from "../ticket/deskView";
import { useDeskOptions } from "../ticket/useDeskOptions";
import { MeetingResultCard } from "../huddle/MeetingResult";
import { taskStart, TASK_START_HINT } from "../ticket/taskStart";
import { revealPassage } from "../chatsearch/passage";
import { finishJump, pendingJump, useChatJump } from "../chatsearch/chatJump";
import {
  api, NotStarted, onReconnect, subscribe, type Huddle, type MeetingResult, type OutputFile, type QueuedMessage, type SessionEntry, type TryIt, type Ticket,
} from "../../lib/api";
import { HuddleCard } from "../huddle/HuddleCard";
import { ReadHuddle, WaitingHuddle } from "../huddle/HuddleDigest";
import { fromHuddle, waitingBoxes } from "../huddle/huddleText";
import type { TeamRequest } from "../team/Team";
import { TeammateCard } from "../team/TeammateCard";
import { SquadCard } from "../team/SquadCard";
import { AutomationCard, openAutomations } from "../schedules/AutomationCard";
import { KeysBox } from "../connections/KeysBox";
import { ConnectBox } from "../connections/ConnectBox";
import { ContextChip } from "./ContextPanel";
import { autoGrow } from "../../lib/autoGrow";
import { branchTicket } from "../../lib/branch";
import { BranchCard } from "../board/BranchCard";
import { DeleteCard } from "../../components/DeleteCard";
import { ScheduleDeleteCard } from "../schedules/ScheduleDeleteCard";
import { HelperRuleCard } from "../helper/HelperRuleCard";
import { AgentRows } from "./AgentRow";
import { useBotName } from "../avatar/AvatarFace";
import { useProvider } from "../../hooks/useProviders";
import { aiGaps, aiNoteText, gapReason } from "../../lib/aiGaps";
import type { ProviderCapabilities } from "../../lib/api/types/providers";
import type { ProviderId } from "../../lib/models";
import { avatarColor } from "../avatar/avatar";
import { WorkflowBlocks } from "./WorkflowBlock";
import { ToolRows } from "./ToolRows";
import { JumpLatest } from "./JumpLatest";
import { ArrowUpIcon, BranchIcon, CheckIcon, ChatIcon, ClockIcon, CloseIcon, FileCodeIcon, TerminalIcon } from "../../components/icons";
import type { MenuItem } from "../../app/HeaderMenu";
import { useTypeTrigger } from "../../lib/typeTrigger";
import { useImagePaste } from "../../lib/imagePaste";
import { ChatComposer } from "./ChatComposer";
import { KeyHint } from "../../components/KeyHint";
import { ProposalCard } from "../family/ProposalCard";
import { QuestionsForm } from "../ticket/QuestionsForm";
import { type FormPreview, mockupPath } from "../ticket/formPreview";
import { waitingChip } from "../ticket/formSteps";
import { RecoveryBanner } from "../board/RecoveryBanner";
import { ModelWarningBanner, ticketModelWarning } from "../ticket/ModelWarning";
import { UndoBar, UndoneNote, UserMessage } from "./MessageActions";
import { SetupRow } from "../../components/SetupRow";
import { StatusNoteView, useFeatureStatus } from "../ticket/StatusBlock";
import { authorOf, matchUpdates } from "../files/taskResults";
import { TaskResults } from "../files/ResultCardView";
import { RunUndoCard, useRunUndo } from "./RunUndoCard";
import { byIdOf, familyOf, hiddenTool, withYouTool } from "../family/family";
import { type StepInfo, type StepMsg, useStepMessages } from "../ticket/StepMessages";
import { QuestionText } from "../ticket/QuestionText";
import { LateNote, stillLate } from "./LateNote";
import { TaskCard, TaskSheet, TaskTrail, useSheet, WaitingButton } from "../ticket/TaskSheet";
import { shortNote, waitingItems, type WaitingItem } from "../ticket/taskCards";
import { useSimpler } from "../ticket/Simpler";
import { blankReply, replyText, simplifiable } from "../ticket/simplifyText";
import { ChatTeammate, ErrorTurn, LIVE_THINKING, LetterAvatar, ReplyActions, ReplyAnnouncer, StepsLine, TimeDivider, Turn, WorkingRow, useWorkingRing } from "./ConvTurn";
import { DoneCheckCard } from "./DoneCheckCard";
import { TryItCard } from "./TryItCard";
import { changedWith } from "./filePaths";
import { IdeasCard } from "../ideas/IdeasCard";
import { SnippetOfferCard } from "./SnippetOfferCard";
import { SendAll, SendCard } from "./SendCard";
import { listing, type Listing } from "./sendFiles";
import { askCard, finishCardAsk, placeSendCards, useCardAsk, useHeldPlaces } from "./sendCards";
import { type ChatPlace, keepPlace, newSince, openChats, placeOf, topMessage } from "./chatPlace";
import { ideaGroups } from "../ideas/ideasText";
import { fromAutomation, fromTicket, labelOutside, chatTimeline, huddleRuns, outsideKey, placeByTime, plainActivity, splitFolded, stepsSummary, waitingIdle, type TurnLayout } from "./chatTurns";
import { DockedLive } from "./ComposerStrip";
import { dockShown, needsYou } from "./stripRules";
import { ASKED_IN_WORDS, attentionGoal, failedRun, OPEN_BOX, REPLY, type BoxKind } from "../board/attentionGoal";
import { namedCard } from "../board/needMe";
import { failedLine } from "../../lib/failedLine";
import { FORM_GAP, jumpAfterScroll, SHOW_JUMP, stickAfterScroll } from "./chatFollow";
import { useChatFollow } from "../../hooks/useChatFollow";
import { useCovered } from "../../hooks/useCovered";
import { FileLinkContext } from "../../lib/fileLinkContext";
import { StallActions, stallWait } from "../../components/StallActions";
import { useSnippetPicker } from "../board/SnippetPicker";
import { SeenByPeople } from "../share/SeenByPeople";
import { useShareChat } from "../share/useShareChat";
import { GuestPartView, guestParts, useGuests } from "./GuestTurn";
import { aim, draftWait, type Reach } from "./guestText";
import { useSlashCommands, useSlashPicker } from "../../components/SlashPicker";
import { filesByReply, STATUS_FILES } from "../files/fileCards";

import { expired, handoff as handoffOf, liveView, repeats, saved, withHandoff, type Handoff } from "../../lib/liveReply";
import { handedOver, heldByReply, inSession, liveProgress, userAfterSaved, type Pending } from "../../lib/pendingBubbles";
import { copyFile, downloadFile } from "../../lib/share";
import { asideKey, draftKey, formKey } from "../../lib/drafts";
import { fullTime, timeAgo } from "../../lib/time";
import { useLoadAgain } from "../../hooks/useLoadAgain";
import { useNow } from "../../hooks/useNow";
import { AskAbout, useMessageBox } from "./AskAbout";
import { Markdown } from "./Transcript";
import { TicketText } from "../../components/TicketText";
import { usePersistentState } from "../../hooks/usePersistentState";
import { usePhone } from "../../hooks/usePhone";
import { isTouch } from "../../lib/sheet";
import { enterSends } from "../../lib/enterSends";
import { reducedMotion } from "../../lib/motion";
import { keepSame, MemoBlock } from "./chatMemo";
import { recentOutputs } from "../files/outputsOnce";
import { useStop } from "./useStop";
import { BackgroundBar, UserText, WakeNote, type Block, speaker, OLD_LINE_MIN_TOKENS, before, CARDS, group, HANDOFF_RETRY_MS, SENDING_RECHECK_MS, UNREADABLE, RESEND, RETRY, REFINE, ChatFiles, delivered, OPEN_REUSE_MS, SIDE_WAIT_MS } from "./ChatParts";
import { useChatForms, type CardActions } from "./useChatForms";
import { type ChatDraft, draftText, editDraft, isTypedDraft, useChatSend, whose } from "./useChatSend";
import { ASIDE_COMMAND, ASIDE_NAMES, asideText, clearAsked, SideChatContext, useQuotesIn } from "./sideChat";
import { addQuote } from "./askQuote";
import { QuickReplies } from "./QuickReplies";
import { sendStatus, useUnderway } from "../ticket/startOnce";
import { quickReplies } from "./quickReplyRules";
import { offerDiscarded, type MessageBox } from "./discardUndo";
import { useQueuedEdits } from "./useQueuedEdits";
import { useChatRewind } from "./useChatRewind";
import { SignInPauseBanner } from "../browsers/SignInPause";

/** Place notes relative to the last step in each consecutive group. */
const blockAt = (b: Block) => (b.kind === "entry" ? b.e.at : b.items.at(-1)!.at);


/** How long the chat keeps an open form in view after coming back from its preview, while cards below it load. */
const FORM_HOLD_MS = 1500;

const NO_ENTRIES: SessionEntry[] = [];

/** A sender's colour (their letter face's) for its tinted bubble and name: `--peer` in styles.css `.peer-turn`. */
const peerTint = (seed: string) => ({ "--peer": avatarColor(seed) }) as CSSProperties;
/** The face of a Claude session outside the board: a terminal, in the board's own greys (styles.css .outside-av). */
const OutsideAvatar = () => <span className="turn-av outside-av" aria-hidden><TerminalIcon size={20} /></span>;

/** How long the typing bubble stays out of view before the docked fox row stands in for it. */
const DOCK_AFTER_MS = 250;

export function Chat({ slug, ticket, tickets, onOpenTicket, onOpenTasks, onOpenOutput, onError, onDeleted, onPendingProposal, huddle = null, meetingResult = null, onOpenHuddle, onOpenTeam, onFilesChanged, contextRequest = 0, formRequest = 0, onFormCount, inDrawer, turnBar, boardAi = null, onNeed, askRequest, onWrite, quiet = false }: {
  /** It stands beside a teammate's chat or was opened from it: the quieter look (`.quiet-chat`), and the box says what it answers. */
  quiet?: boolean;
  /** The board's AI, for a ticket that inherits it (its chat's AI wins once there is one). */
  boardAi?: ProviderId | null;
  /** A Date.now() stamp: a new one opens the Context panel (the ticket ⋯ menu's Context item). */
  contextRequest?: number;
  /** A Date.now() stamp: a new one scrolls to the open questions form (back from a preview opened from it). */
  formRequest?: number;
  onFormCount?: (count: number | null) => void;
  slug: string;
  ticket: Ticket;
  /** The board's tickets, to tell which proposed new tickets already exist. */
  tickets: Ticket[];
  onOpenTicket: (id: string) => void;
  /** Open the Tasks tab (the feature status and its tasks), from the "Waiting on you" line. */
  onOpenTasks?: () => void;
  /** Show a file of the ticket's outputs folder (path relative to it) in the Outputs tab. */
  onOpenOutput?: (name: string, form?: FormPreview) => void;
  onError: (m: string) => void;
  onDeleted?: () => void;
  /** The newest proposal card not applied yet, as its Apply action (null when none): ⌘⇧Enter in the panel applies it. */
  /** The newest unapplied proposal's apply; start: also move the ticket to Ready. */
  onPendingProposal?: (card: CardActions | null) => void;
  /** The ticket's huddle, to tell whether a proposed one was started. */
  huddle?: Huddle | null;
  meetingResult?: MeetingResult | null;
  onOpenHuddle?: () => void;
  /** Open the Team side panel: a proposed teammate's editor (Edit first) or a saved one (Open in Team). */
  onOpenTeam?: (r: TeamRequest) => void;
  /** A rewind put files back: the Changes tab reloads its list. */
  onFilesChanged?: () => void;
  /** The drawer owns routine notices. A task preview keeps its own notices. */
  inDrawer?: boolean;
  /**
   * The review action in the log, or the phone's "Your turn" line just above the message box (TicketDrawer). forForm: it asks to answer questions; while
   * a form is open here its button scrolls to that form (render gets showOpenForm) and the waiting chip stays hidden.
   * start: it offers Start work, which gives way to ready answers. retry: the ticket's run failed, so its button is
   * "Try again" (render gets what it does) and the red line in the chat has none.
   */
  turnBar?: { inline?: boolean; start?: boolean; retry?: boolean; forForm: boolean; render: (openForm: (() => void) | null, retry: { run: () => void; off: boolean } | null) => ReactNode } | null;
  /** Told what this chat waits for (null: nothing), for the desk's bar on top of the ticket, which says it and has its
   *  button. Without it (a task's side sheet) the chat keeps its own "Answer N questions" chip. */
  onNeed?: (need: ChatNeed | null) => void;
  /** The desk's sheet asks someone to visit: their @handle goes in the message box ("" opens the list). `n`: each request. */
  askRequest?: { handle: string; n: number } | null;
  /** The ticket was opened to reply in it (Reply on its card, Answer in the Inbox), or with Check, Add keys or Connect a service: called once that is dealt with. */
  onWrite?: () => void;
}) {
  // The ticket's AI, driven by its capabilities: rewind, fork and the / menu show greyed with a plain reason
  // (lib/aiGaps.ts) for an AI without them; parts with no meaning there (the old-chat line, Claude version warnings) are left out.
  const ai = useProvider(ticket, { provider: boardAi });
  const caps = ai.capabilities;
  // Who the chat's words name: whoever sits at the desk.
  const botName = useOwnerName();
  const ownerId = deskWho(ticket, ai.id);
  const nameOf = (id: string) => id && !botName.waiting?.(id) ? authorName(botName, id) : "The teammate";
  const claude = nameOf(ownerId);
  /** The AI's own name, for what that AI can't do. */
  const aiName = useBotName(ai.id);
  const running = !!ticket.running;
  const [page, setPage] = useState<{ entries: SessionEntry[]; start: number } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Scrolled up: offer a jump back down; "fresh" = something new arrived meanwhile.
  const [jump, setJump] = useState<{ fresh: boolean } | null>(null);
  const [showWarnDetails, setShowWarnDetails] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const phone = usePhone();
  /** The old-chat line opens the Context panel too. */
  const [contextLocal, setContextLocal] = useState(0);
  // Relative times ("3m ago") on the messages: redrawn on this tick when their text changes (blockDeps).
  useNow();
  // Sent messages not yet in the session file (the server's queue covers ones Claude hasn't read).
  // steer: sent while Claude was working, so it waits for the server queue instead of joining the timeline.
  const [pending, setPending] = useState<Pending[]>([]);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  // One that passes a person's message on shows as that message (features/share).
  const queued = (ticket.queued ?? []).filter((q) => !q.share);
  // Unsent text survives closing the drawer, switching tickets and reloads.
  // Older boards saved typed drafts and suggestions as plain strings. Keep guest mentions, but no restart until cleared.
  const uploadKey = draftKey(slug, ticket.id);
  const [stored, storeDraft] = usePersistentState<ChatDraft>(uploadKey, () => "",
    (v) => !draftText(v).trim(), (v) => typeof v === "string" || isTypedDraft(v) || typeof v?.suggestion === "string");
  const draft = draftText(stored);
  const setDraft = (next: string | ((prev: string) => string), pick?: PickedMention) => storeDraft((prev) => {
    const text = typeof next === "function" ? next(draftText(prev)) : next;
    return editDraft(prev, text, pick);
  });
  useMessageBox({ box: composer, setDraft });
  const images = useImagePaste(setDraft, "inline", { key: uploadKey, text: draft, target: composer });
  // Typing `@` lists other AIs and teammates who can answer here (chat guests), then the snippets.
  const guests = useGuests(slug, ticket);
  // People the ticket is shared with, and what they wrote.
  const personChat = useShareChat(slug, ticket, page?.entries ?? NO_ENTRIES, claude);
  const sideChats = useContext(SideChatContext);
  /** The box asks a side question. Kept with the words, so they never go to the ticket's run by mistake. */
  const [aside, setAside] = usePersistentState<boolean>(asideKey(slug, ticket.id), () => false, (v) => !v, (v) => v === true);
  const canAside = !!sideChats && running && caps.aside;
  /** What is typed or pasted in the box: `/aside` or `/btw` at its start turns it to a side question. */
  const typeBox = (text: string, pick?: PickedMention) => {
    const rest = canAside && !aside ? asideText(text) : null;
    if (rest !== null) setAside(true);
    setDraft(rest ?? text, pick);
  };
  const setVisible = (text: string, pick?: PickedMention) =>
    typeBox(markdownOf(editNote(imageNote(draft), text)), pick);
  const snippets = useSnippetPicker({ slug, ref: composer, setValue: setVisible, lead: personChat.lead(guests.lead) });
  const commands = useSlashCommands(slug, ticket.id);
  const simpler = useSimpler(slug, ticket.id, claude);
  // Who sits at this ticket's desk, and (while the box is in use) who else the message could go to.
  const sits = botName(ownerId);
  const authors = useMemo(() => ({ teammate: ownerId, teammateAt: ticket.teammateAt, earlierSessions: ticket.earlierSessions }), [ownerId, ticket.teammateAt, ticket.earlierSessions]);
  const [boxFocus, setBoxFocus] = useState(false);
  const boxOn = boxFocus || !!draft.trim();
  const { options: deskOptions } = useDeskOptions(slug, ticket, boxOn);
  const slashList = useMemo(() => {
    const own = caps.slashCommands ? commands : [];
    return canAside && !aside ? [ASIDE_COMMAND, ...(own ?? []).filter((c) => !ASIDE_NAMES.includes(c.name))] : own;
  }, [caps.slashCommands, commands, canAside, aside]);
  const slash = useSlashPicker({ commands: slashList, ref: composer, setValue: setVisible });
  // The "+" menu's Snippet and Skill type `@` / `/` at the caret and open their picker.
  const typeTrigger = useTypeTrigger(composer, setVisible, () => {
    snippets.handlers.onSelect();
    slash.handlers.onSelect();
  });
  const callers: Reach[] = [{ who: sits }, ...(deskOptions?.options ?? []).map((o) => ({ who: botName(o.who) }))];
  /** Turns the box to someone, with the cursor at its end. */
  const aimBox = (h: string) => {
    const who = botName(h);
    setDraft((d) => aim(d, who, sits, [...callers, { who }]));
    requestAnimationFrame(() => {
      const el = composer.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  };
  useEffect(() => {
    if (!askRequest) return;
    if (askRequest.handle) return aimBox(askRequest.handle);
    const frame = requestAnimationFrame(() => { composer.current?.focus(); typeTrigger("@"); });
    return () => cancelAnimationFrame(frame);
  }, [askRequest?.n]);
  // An answer from a side chat goes in the box as a quote.
  useQuotesIn(slug, ticket.id, (text) => { setAside(false); setDraft((d) => addQuote(d, text)); }, () => requestAnimationFrame(() => {
    const el = composer.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollTop = el.scrollHeight;
  }));
  const [asking, setAsking] = useState(false);
  /** Why the question couldn't be asked aside, for the words it was about. */
  const [asideError, setAsideError] = useState<{ text: string; why: string } | null>(null);
  // The words stay in the box until the board has them: whatever goes wrong, nothing is lost.
  const askAside = async () => {
    if (!sideChats || asking || !draft.trim() || images.uploading || images.interrupted) return;
    const asked = stored;
    setAsking(true);
    setAsideError(null);
    try {
      const chat = await api.askAside(slug, ticket.id, draft.trim(), whose(asked, draft.trim()));
      clearAsked(slug, ticket.id, asked);
      storeDraft((now) => (draftText(now) === draftText(asked) ? "" : now));
      setAside(false);
      sideChats.open(chat);
    } catch (e) {
      setAsideError({ text: draftText(asked), why: (e as Error).message });
      composer.current?.focus({ preventScroll: true });
    } finally {
      setAsking(false);
    }
  };
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  // Text Claude is writing right now (from the run's partial-message stream); not yet in the session file.
  const [live, setLive] = useState("");
  const liveRef = useRef("");
  liveRef.current = live;
  // Replies that finished streaming but aren't in the loaded conversation yet.
  const [handoff, setHandoff] = useState<Handoff[]>([]);
  const entriesRef = useRef<SessionEntry[]>([]);
  const pageStart = useRef(0);
  // loadTail calls overlap (draft, activity, session watcher): a slower, older response must not win.
  const tailSeq = useRef(0);
  const tailApplied = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);
  // Follows new content at the bottom; the jump state is declared above.
  /** The open form is the last thing said (set below, once the timeline is known). */
  const formEnds = useRef(false);
  /** Kept at the place he was reading for a moment (below): cards loading there are no new messages. */
  const holding = useRef(false);
  /** How much of the log's bottom lies behind the message box and what stands over it. */
  const under = useRef(0);
  const { stickToBottom, lastGap, pressing, noteScroll, endOf, gapOf, resized } = useChatFollow(scroller, () => { if (!holding.current) setJump((j) => (j?.fresh ? j : { fresh: true })); },
    () => {
      if (formEnds.current) return openFormEl();
      // Nor past the card whose text he is typing in.
      const card = document.activeElement?.closest<HTMLElement>(".send-edit")?.closest<HTMLElement>(".send-card");
      return card && scroller.current?.contains(card) ? card : undefined;
    }, under);
  const over = useRef<HTMLDivElement>(null);
  const covers = useCovered(over, under, resized);
  /** Out of sight counts from 40px of a card on; what is behind the box is out of sight too. */
  const inSight = `-40px 0px ${-(40 + covers)}px`;
  const keepOffset = useRef<number | null>(null);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // When the run last ended (null while it runs): finished replies wait for their saved copy until a little after.
  const endedAt = useRef<number | null>(running ? null : Date.now());
  const { stopping, stop } = useStop(slug, ticket, running, onError);
  const refine = REFINE(ticket.status);
  // A feature's status lives in the Tasks tab; its main chat shows one "Waiting on you" line on top while something
  // waits on the user, and the user's notes in the timeline.
  const feature = useFeatureStatus(slug, ticket, tickets);
  // A main ticket's "with you" steps talk to the user here: their messages and forms show inline, answered right here.
  const stepTalk = useStepMessages(slug, ticket, tickets);
  // A task opened in the side sheet (from its card, the waiting list or the URL): only one of this ticket's own tasks.
  const sheet = useSheet(ticket.id);
  const sheetTask = sheet.id && sheet.id !== ticket.id && familyOf(tickets, ticket.id).some((r) => r.ticket.id === sheet.id)
    ? tickets.find((t) => t.id === sheet.id) ?? null : null;
  // What opened the sheet gets the focus back when it closes (Safari doesn't focus a clicked button).
  const sheetOpener = useRef<HTMLElement | null>(null);
  const openSheet = (id: string, opener: HTMLElement) => {
    sheetOpener.current = opener;
    sheet.open(id);
  };
  useEffect(() => {
    if (sheetTask) return;
    const el = sheetOpener.current;
    sheetOpener.current = null;
    if (el?.isConnected) el.focus({ preventScroll: true });
  }, [!!sheetTask]);
  // A slow step chat or status doesn't hold the notes back for long once the conversation is in.
  const [sideWaited, setSideWaited] = useState(false);
  const pageIn = page !== null;
  useEffect(() => {
    setSideWaited(false);
    if (!pageIn) return;
    const t = setTimeout(() => setSideWaited(true), SIDE_WAIT_MS);
    return () => clearTimeout(t);
  }, [pageIn, ticket.id]);

  // A board command can have a reply before the first AI session exists.
  const loadTail = useCallback(async (): Promise<SessionEntry[] | null> => {
    const seq = ++tailSeq.current;
    const r = await api.conversation(slug, ticket.id);
    if (seq < tailApplied.current) return null;
    tailApplied.current = seq;
    setLoadError(null);
    setPage((prev) => {
      if (!prev) return { entries: r.entries, start: r.start };
      // Entries that did not change keep the objects already on screen, so their blocks aren't drawn again; a
      // refresh that changed nothing keeps the page as it is (no redraw at all).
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
  }, [slug, ticket.id, ticket.sessionId]);

  const reload = useCallback(() => {
    setLoadError(null);
    loadTail().catch((e) => {
      setLoadError(e.message);
      setPage((p) => p ?? { entries: [], start: 0 });
    });
  }, [loadTail]);
  useLoadAgain(loadError, () => void loadTail().catch(() => {}));

  const {
    actionsOff, forkFrom, rewound, setUndo, setUndone, undo, undoRewound, undone,
  } = useChatRewind({
    composer, draft, onFilesChanged, onOpenTicket, queued, reload, running, setDraft, setPage, slug, stickToBottom,
    ticket,
  });
  useEffect(() => {
    setPage(null);
    setHandoff([]);
    reload();
  }, [reload]);
  const growDraft = useCallback(() => {
    const el = composer.current;
    autoGrow(el, 8, phone ? window.visualViewport?.height : undefined);
    if (phone && el && document.activeElement === el && el.selectionStart === el.value.length) {
      el.scrollTop = el.scrollHeight;
    }
  }, [phone]);
  useLayoutEffect(growDraft, [draft, growDraft]);
  // At another width the text takes other lines: full screen, a dragged edge. Measured half way, an empty box stayed tall.
  useEffect(() => {
    const el = composer.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      growDraft();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [growDraft]);

  // When the keyboard or draft changes height, bring the recipients back above the
  // pinned composer. Leave manual scrolling alone between size changes.
  useLayoutEffect(() => {
    const panel = composer.current?.closest<HTMLElement>(".panel");
    const box = composer.current?.closest(".composer");
    if (!phone || !panel || !box || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (panel.parentElement?.classList.contains("kb-open") && document.activeElement === composer.current) {
        panel.scrollTop = panel.scrollHeight;
      }
    });
    observer.observe(panel);
    observer.observe(box);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", growDraft);
    return () => {
      viewport?.removeEventListener("resize", growDraft);
      observer.disconnect();
    };
  }, [phone, growDraft]);
  // The live connection came back (board restart, laptop sleep, a long freeze): updates were missed, so reload.
  useEffect(() => onReconnect(() => void loadTail().catch(() => {})), [loadTail]);
  // While a sent message still says "sending", check the conversation now and then in case its update was missed.
  const waitingToShow = pending.length > 0;
  useEffect(() => {
    if (!waitingToShow) return;
    const timer = setInterval(() => {
      if (typeof document === "undefined" || !document.hidden) loadTail().catch(() => {});
    }, SENDING_RECHECK_MS);
    return () => clearInterval(timer);
  }, [waitingToShow, loadTail]);

  // Live updates: session file changes (terminal) and run activity (board) both refresh the tail.
  useEffect(() => subscribe((e) => {
    if (e.type === "draft" && e.profile === slug && e.id === ticket.id) {
      if (e.text) setLive(e.text);
      else if (e.final) {
        // Message finished: show all of it until the saved copy is loaded, then swap without a gap.
        const h = handoffOf(e.final, entriesRef.current.length);
        setHandoff((hs) => withHandoff(hs, h));
        setLive("");
        loadTail().catch(() => {});
      } else {
        // Cleared without the finished text: keep what streamed on screen until its saved copy shows.
        if (liveRef.current) {
          const h = handoffOf(liveRef.current, entriesRef.current.length);
          setHandoff((hs) => withHandoff(hs, h));
          setLive("");
        }
        loadTail().catch(() => {}).finally(() => setLive(""));
      }
      return;
    }
    const mine = (e.type === "session.updated" || e.type === "activity") && e.profile === slug && e.id === ticket.id;
    if (!mine || refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      loadTail().catch(() => {});
    }, 700);
  }), [slug, ticket.id, loadTail]);

  // A run just finished: pick up the final message even if no more events arrive. A reply's own message that never
  // reached the session (Stop before Claude read it) can't arrive any more: drop its bubble so it doesn't stick below
  // later messages. Messages sent after this point are left alone.
  const mounted = useRef(false);
  useEffect(() => {
    // Opening the chat already loads the conversation (above): only a change of running counts here.
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    endedAt.current = running ? null : Date.now();
    if (running) return;
    // A reply still streaming when the run ended stays until its saved copy shows (or briefly, if it never does).
    if (liveRef.current) {
      const h = handoffOf(liveRef.current, entriesRef.current.length);
      setHandoff((hs) => withHandoff(hs, h));
      setLive("");
    }
    const before = pendingRef.current.filter((p) => !p.steer);
    loadTail()
      .then((tail) => {
        if (!tail) return;
        const stale = before.filter((p) => !delivered(tail, p.text));
        if (stale.length) setPending((ps) => ps.filter((p) => !stale.includes(p)));
      })
      .catch(() => {})
      .finally(() => setLive(""));
  }, [running]);

  const {
    cancelEdit, discard, editable, editing, fromUser, saveEdit, setEditing,
  } = useQueuedEdits({
    composer, onError, pendingRef, queued, running, setPending, slug, ticket,
  });

  const rawEntries = page?.entries;
  const loadedFrom = page && page.start > 0 ? page.entries[0]?.at : undefined;
  // Keyed on outsideKey: ticket.outsideIn and ticket.queued are new arrays on every ticket update.
  const marksKey = outsideKey(ticket.outsideIn, ticket.queued);
  const outside = useMemo(() => ({ marks: ticket.outsideIn, held: new Set((ticket.queued ?? []).map((q) => q.id)) }), [marksKey]);
  const entries = useMemo(() => labelOutside(rawEntries ?? [], outside.marks, loadedFrom, outside.held), [rawEntries, outside, loadedFrom]);
  entriesRef.current = entries;
  pageStart.current = page?.start ?? 0;
  // Problem and question results from before the user's last own message were already seen: they start closed.
  // Runs that edited a folder without version history in place: their card with Undo, placed at each run's end.
  const runUndo = useRunUndo(slug, ticket.id, ticket.runEndedAt);
  const underway = useUnderway(slug, ticket.id);
  // A message saved without its time counts as just before what came after it.
  const lastMineAt = useMemo(() => {
    const i = entries.findLastIndex((e) => e.role === "user" && e.kind === "text" && !e.peer);
    return i < 0 ? undefined : entries.slice(i).find((e) => e.at)?.at;
  }, [entries]);
  // Its things to fix wait for the user until they write something after it (a meeting the board called itself is its AI's to answer).
  const found = meetingResult?.items.length && huddle?.closedAt && !huddle.auto && ticket.status !== "done" && !running
    && !(lastMineAt && lastMineAt > huddle.closedAt) && !pending.length && !queued.some((q) => !q.peer) ? meetingResult.items.length : null;
  // Finished replies still waiting for their saved copy; filtered here so both never show at once.
  const waitingHandoff = useMemo(() => handoff.filter((h) => !saved(entries, h)), [handoff, entries]);
  useEffect(() => {
    if (waitingHandoff.length !== handoff.length) setHandoff(waitingHandoff);
  }, [waitingHandoff, handoff]);
  // The saved copy lags the stream (the session file gets a message once all of it, tool calls too, has streamed):
  // poll until it shows; give up only a little after the run ended (see expired).
  const handingOff = handoff.length > 0;
  // Reply text on screen: the status line doesn't repeat an excerpt of it.
  const onScreen = useMemo(() => [
    ...waitingHandoff.map((h) => h.text),
    entries.findLast((e) => e.role === "assistant" && e.kind === "text")?.text ?? "",
  ], [waitingHandoff, entries]);
  // What the run is doing now ("Running gh"), for the live line; not when it only repeats reply text on screen.
  const activity = stopping ? "Stopping…"
    : ticket.lastActivity && ticket.lastActivity !== "Starting…" && !repeats(ticket.lastActivity, onScreen) ? ticket.lastActivity : null;
  useEffect(() => {
    if (!handingOff) return;
    const timer = setInterval(() => {
      const now = Date.now();
      setHandoff((hs) => (hs.some((h) => expired(h, now, endedAt.current)) ? hs.filter((h) => !expired(h, now, endedAt.current)) : hs));
      loadTail().catch(() => {});
    }, HANDOFF_RETRY_MS);
    return () => clearInterval(timer);
  }, [handingOff, loadTail]);
  // Output files for the cards under replies; refreshed when the end of the conversation changes or a run starts or
  // ends ("Load earlier" adds older messages only, so it doesn't refetch). Opening the chat reuses the list the ticket
  // panel just asked for.
  const [files, setFiles] = useState<OutputFile[]>([]);
  const newestUuid = entries.at(-1)?.uuid;
  const filesAsked = useRef<string | null>(null);
  const filesAsks = useRef(0), filesShown = useRef(0);
  // The messages ready to send name files too: a new or changed one asks for the list again.
  const sendKey = `${slug}/${ticket.id} ${(ticket.sendCards ?? []).filter((c) => c.files?.length).map((c) => `${c.id}:${c.version}`).join()}`;
  const [sendListed, setSendListed] = useState<{ for: string; state: Listing["state"] } | null>(null);
  useEffect(() => {
    if (!pageIn) return;
    const first = filesAsked.current !== ticket.id;
    filesAsked.current = ticket.id;
    const ask = ++filesAsks.current;
    // An older question answered late never replaces a newer answer.
    const answer = (list: OutputFile[] | null) => {
      if (ask < filesShown.current) return;
      filesShown.current = ask;
      if (list) setFiles(list);
      setSendListed({ for: sendKey, state: list ? listing(list).state : "unsure" });
    };
    recentOutputs(slug, ticket.id, first ? OPEN_REUSE_MS : 0).then(answer, () => answer(null));
  }, [slug, ticket.id, pageIn, newestUuid, running, sendKey]);
  /** For the message cards: a card newer than the list may name a file made since. */
  const sendOutputs: Listing = { files, state: sendListed?.for === sendKey ? sendListed.state : "loading" };
  const pinned = !!ticket.main || !!feature.status;
  const cards = useMemo(() => filesByReply(entries, files, pinned ? STATUS_FILES : undefined), [entries, files, pinned]);
  // Drop optimistic bubbles once the session file contains the message.
  useEffect(() => {
    if (pending.some((p) => delivered(entries, p.text))) setPending((ps) => ps.filter((p) => !delivered(entries, p.text)));
  }, [entries, pending]);

  // Opening a ticket whose questions form waits shows the top of that form, not the bottom of the chat (once per ticket).
  const landedOn = useRef<string | null>(null);
  const previousTail = useRef<string>();
  // Where he was reading when he left this chat (chatPlace.ts): it opens there again. Null once there, or not to be used.
  const backTo = useRef<ChatPlace | null>(null);
  // An alert's card, Check or a search hit takes the chat somewhere itself, and so does an open form (below).
  const hitJump = useChatJump();
  const cardAsk = useCardAsk();
  const sentTo = useRef<string | null>(null);
  // The message to send that the ticket's row names; opened with Check, its card comes into view once it is drawn.
  const toSend = namedCard(ticket)?.id ?? null;
  const showCard = (id: string) => askCard({ board: slug, ticket: ticket.id, card: id, edit: false });
  const checked = onWrite ? toSend : null;
  useEffect(() => { if (checked) showCard(checked); }, [checked, ticket.id, slug]);
  // The box that Add keys or Connect a service leads to, the same way.
  const boxKind = attentionGoal(ticket.attention)?.box ?? null;
  const showBox = (box: BoxKind) => askCard({ board: slug, ticket: ticket.id, card: null, box, edit: false });
  const boxAtOpen = onWrite ? boxKind : null;
  useEffect(() => { if (boxAtOpen) showBox(boxAtOpen); }, [boxAtOpen, ticket.id, slug]);
  const boxAsk = cardAsk?.box && cardAsk.board === slug && cardAsk.ticket === ticket.id ? cardAsk : null;
  if (checked || boxAtOpen || (cardAsk?.board === slug && cardAsk.ticket === ticket.id) || (hitJump?.board === slug && hitJump.ticket === ticket.id)) {
    sentTo.current = ticket.id;
    backTo.current = null;
  }
  const scrollHolds = useRef(new Set<() => void>());
  /** Keeps `target` this far under the top of the view while cards around it load, until he scrolls or touches the chat. */
  const holdAt = (el: HTMLElement, target: HTMLElement, offset: number, stuck: () => boolean, onEnd?: () => void) => {
    const until = Date.now() + FORM_HOLD_MS;
    const events = ["wheel", "touchstart", "mousedown", "keydown"];
    let stop = false;
    const end = () => {
      scrollHolds.current.delete(quit);
      for (const t of events) el.removeEventListener(t, quit);
      onEnd?.();
    };
    const quit = () => { stop = true; end(); };
    const hold = () => {
      if (stop) return;
      if (Date.now() > until || !target.isConnected) return end();
      el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - offset;
      stickToBottom.current = stuck();
      lastGap.current = gapOf(el);
      requestAnimationFrame(hold);
    };
    for (const t of events) el.addEventListener(t, quit, { passive: true });
    scrollHolds.current.add(quit);
    hold();
  };
  /**
   * A message's card (or a key or connect box) in the middle of the chat, or from its top when it is taller. At once and
   * held there: a phone's bar comes or goes at the same moment, which would stop a smooth scroll halfway. The keyboard goes
   * to the card itself, never to a button in it: Enter right after must not send.
   */
  const landOnCard = (card: HTMLElement) => {
    const el = scroller.current;
    if (!el) return;
    if (!card.contains(document.activeElement)) {
      card.tabIndex = -1;
      card.focus({ preventScroll: true });
    }
    holding.current = true;
    holdAt(el, card, Math.max(FORM_GAP, (el.clientHeight - under.current - card.offsetHeight) / 2), () => false, () => { holding.current = false; });
  };
  useLayoutEffect(() => {
    const key = `${slug}/${ticket.id}`;
    const note = () => {
      const el = scroller.current;
      // Not opened yet, or still on its way back: the place kept before stays.
      if (!el || landedOn.current !== ticket.id || backTo.current) return;
      const top = stickToBottom.current ? null : topMessage(el);
      keepPlace(key, top && { ...top, start: pageStart.current, last: entriesRef.current.at(-1)?.uuid });
    };
    openChats.add(note);
    return () => {
      openChats.delete(note);
      note();
    };
  }, [slug, ticket.id]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const newReply = previousTail.current !== newestUuid && entries.at(-1)?.role === "assistant";
    previousTail.current = newestUuid;
    if (page && landedOn.current !== ticket.id) {
      landedOn.current = ticket.id;
      setJump(null);
      const form = [...el.querySelectorAll<HTMLElement>(".qcard:not(.answered)")].at(-1);
      if (form) {
        el.scrollTop = el.scrollHeight;
        el.scrollTop += form.getBoundingClientRect().top - el.getBoundingClientRect().top - FORM_GAP;
        stickToBottom.current = stickAfterScroll({ gap: gapOf(el), stuck: false, movedDown: false });
        lastGap.current = gapOf(el);
        return;
      }
      // Opening a chat lands at the bottom, whatever the previous ticket's chat was scrolled to, or where he was reading.
      stickToBottom.current = true;
      if (sentTo.current !== ticket.id) backTo.current = placeOf(`${slug}/${ticket.id}`);
    }
    const place = backTo.current;
    const at = place && el.querySelector<HTMLElement>(`[data-entry="${CSS.escape(place.uuid)}"]`);
    if (place && at) {
      backTo.current = null;
      stickToBottom.current = false;
      holding.current = true;
      holdAt(el, at, place.offset, () => false, () => { holding.current = false; });
      setJump(newSince(place, entries) ? { fresh: true } : gapOf(el) > SHOW_JUMP ? { fresh: false } : null);
      return;
    }
    if (keepOffset.current !== null) {
      el.scrollTop = el.scrollHeight - under.current - keepOffset.current;
      keepOffset.current = null;
    } else if (stickToBottom.current && !pressing.current) el.scrollTop = endOf(el);
    else if (newReply && !stickToBottom.current) {
      // A simultaneous rewrap can hide a real arrival from the gap observer.
      setJump((j) => j && !j.fresh ? { fresh: true } : j);
      return;
    }
    lastGap.current = gapOf(el);
  }, [page, pending, running, live, waitingHandoff]);
  // The message he was reading is further up than what a chat opens with: load as far back as he had it.
  useEffect(() => {
    const place = backTo.current;
    if (!place || !page) return;
    if (page.start <= place.start || page.entries.some((e) => e.uuid === place.uuid)) { backTo.current = null; return; }
    const drop = () => { backTo.current = null; };
    const log = scroller.current;
    for (const t of ["wheel", "touchstart", "mousedown", "keydown"]) log?.addEventListener(t, drop, { once: true, passive: true });
    let gone = false;
    // At most 500 entries in one answer; the next one follows when that wasn't enough.
    api.conversation(slug, ticket.id, page.start, Math.min(500, page.start - place.start)).then((r) => {
      if (!gone && backTo.current) setPage((prev) => prev && prev.start === page.start ? { entries: [...r.entries, ...prev.entries], start: r.start } : prev);
    }).catch(drop);
    return () => {
      gone = true;
      for (const t of ["wheel", "touchstart", "mousedown", "keydown"]) log?.removeEventListener(t, drop);
    };
  }, [page?.start, ticket.id, slug]);
  // Back from a form's preview: show that open form (once it is drawn), not the bottom of the chat.
  const formShown = useRef(0);
  useLayoutEffect(() => {
    const el = scroller.current;
    // Consume even a request whose form hasn't been drawn yet. A later Answer
    // click or return from preview has its own stamp and can still show the form.
    if (hitJump?.board === slug && hitJump.ticket === ticket.id && hitJump.uuid !== null) {
      formShown.current = formRequest;
      // The saved reading position can still be settling in an already open ticket.
      for (const release of scrollHolds.current) release();
      return;
    }
    if (!el || !formRequest || formShown.current === formRequest) return;
    const form = [...el.querySelectorAll<HTMLElement>(".qcard:not(.answered)")].at(-1);
    if (!form) return;
    formShown.current = formRequest;
    setJump(null);
    // Cards still loading below the form would pull a chat that sits near the bottom down with them: keep the form
    // in place for a moment, until the user scrolls or touches the chat themselves.
    // At the chat's end it goes on following: that never pulls past the form's top (endTop).
    holdAt(el, form, FORM_GAP, () => formEnds.current);
  });

  /** To the chat's end (endTop: a tall open form shows from its top); past: to the very bottom, under such a form. */
  const toBottom = (past = false) => {
    const el = scroller.current;
    if (!el) return;
    stickToBottom.current = true;
    el.scrollTo({ top: past ? el.scrollHeight : endOf(el), behavior: reducedMotion() ? "auto" : "smooth" });
    setJump(null);
  };

  const {
    asking: askingOld, old, send, sendFresh, submit, failure, retry, dismiss,
  } = useChatSend({
    commands, draft: stored, images, onError, onStaleMention: guests.invalidate, running, setDraft: storeDraft, setPending, setUndo, setUndone, slug, stickToBottom,
    stopping, ticket, toPerson: (text) => !!personChat.to(text),
  });
  /** Words put into the message box, to edit before sending. */
  const intoBox = (t: string, v: ChatDraft) => {
    storeDraft(v);
    requestAnimationFrame(() => {
      const box = composer.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(t.length, t.length);
    });
  };
  /** Hold on a quick reply: it isn't the user's until they change it. */
  const editQuick = (t: string) => intoBox(t, { suggestion: t });

  // A ⌘K chat search hit (chatJump.ts): this chat loads older pages until the message is in, then scrolls to it and
  // rings it. A hit in one of this ticket's tasks opens that task's panel, whose chat takes it. (hitJump: above.)
  useEffect(() => {
    if (!hitJump || hitJump.ticket !== ticket.id || hitJump.board !== slug) return;
    const log = scroller.current;
    const stop = () => finishJump(hitJump);
    const events = ["wheel", "touchstart", "pointerdown", "keydown"];
    for (const event of events) log?.addEventListener(event, stop);
    return () => {
      for (const event of events) log?.removeEventListener(event, stop);
    };
  }, [hitJump?.n, ticket.id, slug]);
  useEffect(() => {
    if (!hitJump || hitJump.board !== slug || hitJump.openIn !== ticket.id && hitJump.ticket !== ticket.id) return;
    if (hitJump.ticket !== ticket.id) {
      if (sheet.id !== hitJump.ticket) sheet.open(hitJump.ticket);
      // No message to find: the open panel is all, and Back out of it must not open it again.
      if (hitJump.uuid === null) finishJump(hitJump);
      return;
    }
    const uuid = hitJump.uuid;
    if (uuid === null) return finishJump(hitJump);
    if (!page) return;
    if (page.entries.some((e) => e.uuid === uuid)) {
      // Drawn on the next frames (a long page can take a few): look for up to 2 seconds.
      const until = performance.now() + 2000;
      let frame = 0;
      const look = () => {
        if (pendingJump() !== hitJump) return;
        const log = scroller.current;
        const el = log?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(uuid)}"]`);
        if (log && el) {
          stickToBottom.current = false;
          revealPassage(log, el, hitJump.query, center => flash(el, center ? "center" : null));
          finishJump(hitJump);
        } else if (performance.now() < until) frame = requestAnimationFrame(look);
        else finishJump(hitJump);
      };
      frame = requestAnimationFrame(look);
      return () => cancelAnimationFrame(frame);
    }
    // Not loaded yet: the pages before, 500 entries at a time; gone (rewound past it): nothing to show.
    if (page.start === 0) return finishJump(hitJump);
    let cancelled = false;
    api.conversation(slug, ticket.id, page.start, 500).then((r) => {
      if (cancelled || pendingJump() !== hitJump) return;
      setPage((prev) => prev && prev.start === page.start ? { entries: [...r.entries, ...prev.entries], start: r.start } : prev);
    }).catch(() => { if (!cancelled) finishJump(hitJump); });
    return () => { cancelled = true; };
  }, [hitJump?.n, page, sheet.id, ticket.id, slug]);

  // Add keys or Connect a service: to its box, the newest open one, loading older pages until the message that holds it is
  // in (500 entries at a time). Its id isn't needed: the board means the newest one too (`pendingKeys`, `pendingConnects`).
  // His own scroll or tap in the chat meanwhile ends the search.
  useEffect(() => {
    const kind = boxAsk?.box;
    const log = scroller.current;
    if (!kind || !page || !log) return;
    let over = false, frame = 0;
    const events = ["wheel", "touchstart", "pointerdown"];
    const stop = () => finishCardAsk();
    for (const event of events) log.addEventListener(event, stop, { passive: true });
    if (page.entries.some((e) => e[kind])) {
      // Drawn on the next frames (a long page can take a few): look for up to 2 seconds.
      const until = performance.now() + 2000;
      const look = () => {
        const el = [...log.querySelectorAll<HTMLElement>(OPEN_BOX[kind])].at(-1);
        if (!el && performance.now() < until) {
          frame = requestAnimationFrame(look);
          return;
        }
        stop();
        if (!el) return;
        flash(el, null);
        landOnCard(el);
        if (boxAsk.focus) el.querySelector<HTMLElement>("input:not(:disabled)")?.focus({ preventScroll: true });
      };
      frame = requestAnimationFrame(look);
    } else if (page.start === 0) stop();
    else {
      api.conversation(slug, ticket.id, page.start, 500).then((r) => {
        if (!over) setPage((prev) => prev && prev.start === page.start ? { entries: [...r.entries, ...prev.entries], start: r.start } : prev);
      }).catch(() => { if (!over) stop(); });
    }
    return () => {
      over = true;
      cancelAnimationFrame(frame);
      for (const event of events) log.removeEventListener(event, stop);
    };
  }, [boxAsk, page, ticket.id, slug]);
  // Left before it got there: the next opening of this ticket starts as usual.
  const asksBox = useRef(false);
  asksBox.current = !!boxAsk;
  useEffect(() => () => { if (asksBox.current) finishCardAsk(); }, [slug, ticket.id]);

  const loadEarlier = async () => {
    if (!page || page.start === 0) return;
    setLoadingEarlier(true);
    try {
      const r = await api.conversation(slug, ticket.id, page.start);
      keepOffset.current = scroller.current ? scroller.current.scrollHeight - under.current - scroller.current.scrollTop : null;
      setPage((prev) => ({ entries: [...r.entries, ...(prev?.entries ?? [])], start: r.start }));
    } finally {
      setLoadingEarlier(false);
    }
  };

  const {
    answerOf, answeredAfter, applyProposal, canStart, closeForm, closedWhy, counts, dismissTeammate, reopenForm, skippedForm,
    earlierForm, familyNote, foldedPlan, followUpOf, formState, formWaiting, forms, newestProposal, openKey, pendingProposal, presets, replacedBy,
    restoreOf, saveTeammate, setPresetsVersion, stateOf, undoProposal, canUndo,
  } = useChatForms({
    entries, onError, onOpenTicket, onPendingProposal, pending, running, slug, ticket, tickets,
  });
  const empty = page !== null && !loadError && entries.length === 0 && !pending.length && !queued.length && !running;

  // "↑ Answer N questions" over the message box while the open form is scrolled out of view.
  const openFormEl = () => [...(scroller.current?.querySelectorAll<HTMLElement>(".qcard:not(.answered)") ?? [])].at(-1);
  let openAt = -1;
  for (const [i, f] of forms) if (f.state === "open" && entries[i]?.questions?.length) openAt = i;
  const openCount = openAt >= 0 ? entries[openAt].questions!.length : null;
  useLayoutEffect(() => {
    if (page && (forms.size || !page.start)) onFormCount?.(openCount);
  }, [onFormCount, openCount, forms.size, page?.start]);
  // A header jump from another tab can reopen a shorter tail than was previously loaded.
  useEffect(() => {
    if (!formRequest || formShown.current === formRequest || !page || openCount || loadingEarlier) return;
    if (forms.size || !page.start) { formShown.current = formRequest; return; }
    void loadEarlier().catch((error) => {
      formShown.current = formRequest;
      onError(error.message);
    });
  }, [formRequest, page, forms.size, openCount, loadingEarlier]);
  const [formOnScreen, setFormOnScreen] = useState(true);
  useEffect(() => {
    const root = scroller.current;
    const form = openCount ? openFormEl() : undefined;
    if (!root || !form || typeof IntersectionObserver === "undefined") return setFormOnScreen(true);
    // On screen while at least 40px of it shows inside the log (a sliver at an edge doesn't count).
    const io = new IntersectionObserver(([e]) => setFormOnScreen(e.isIntersecting), { root, rootMargin: inSight });
    io.observe(form);
    return () => io.disconnect();
  }, [openAt, openCount, page === null, entries.length, inSight]);
  const [resultOnScreen, setResultOnScreen] = useState(true);
  // Whether Claude's typing bubble shows in the log (the docked fox row stands in for it when it doesn't).
  const [liveInView, setLiveInView] = useState(true);
  const barForForm = !!turnBar?.forForm && !!openCount;
  // An option's mockup for the form's inline preview: in outputs/mockups/, or the outputs root as Claude sometimes saves it.
  const loadMockup = useCallback((m: string) => api.outputText(slug, ticket.id, mockupPath(m))
    .catch(() => api.outputText(slug, ticket.id, m)), [slug, ticket.id]);
  const chip = waitingChip(openCount, formOnScreen, barForForm);


  // Message blocks are drawn again only when what they show changes (MemoBlock): the callbacks they hand out read the
  // latest ones through this ref.
  const links = useContext(FileLinkContext);
  /** Open on a file under a reply: the reader over the chat, as for a file the text names. By its full path: a bare name
   *  is looked up in the project folder first and could open another file. */
  const openReplyFile = (name: string) => {
    if (links && ticket.outputDir) links.open(`${ticket.outputDir}/${name}`);
    else onOpenOutput?.(name);
  };
  /** A file that goes out with a message: this ticket's, or one of the task that offered it (`of`). */
  const openSendFile = (path: string, of: string) => {
    if (links) links.open(path, of);
    else if (of === ticket.id) onOpenOutput?.(path.slice(ticket.outputDir!.length + 1));
  };
  const canCopyFile = !!ticket.canCopyFile && onThisMac();
  /** A file in the Outputs tab; a task's side panel has no tabs, so there it opens over the panel. */
  const showOutput = onOpenOutput ?? (links && ticket.outputDir ? openReplyFile : undefined);
  const latest = useRef({ forkFrom, rewound, onError, onOpenHuddle, onOpenOutput, onOpenTicket, openReplyFile });
  latest.current = { forkFrom, rewound, onError, onOpenHuddle, onOpenOutput, onOpenTicket, openReplyFile };
  const latestError = useCallback((m: string) => latest.current.onError(m), []);
  const ticketById = byIdOf(tickets);
  /**
   * What a block shows that can change besides its entries; null: always drawn again (cards with their own state
   * from the ticket and the board, which are few).
   */
  const blockDeps = (b: Block, old: boolean, l: TurnLayout, newest: boolean): unknown[] | null => {
    // Its "3m ago": the text, not the clock, so old messages aren't drawn again every 30 seconds.
    const first = b.kind === "entry" ? b.e : b.items[0];
    const base = [slug, ticket.id, first.at ? timeAgo(first.at) : "", old, l.start, l.lastReply, newest];
    if (b.kind === "tools") {
      const live = !old && newest ? stepsLive : false;
      return [...base, running && !old, live, live ? activity : null, ...b.items];
    }
    if (b.kind !== "entry") return [...base, b.kind, ...b.items];
    const e = b.e;
    if (b.card || e.mockups || e.unreadable) return null;
    if (e.kind === "board" && e.handoff) return [...base, e, ticket.desk?.undo?.at, ...(foldedTries.get(blocks.indexOf(b)) ?? []).map((t) => t.at),
      // What its "Try this" cards link to.
      ...(foldedTries.has(blocks.indexOf(b)) ? [files, ticket.outputDir, runUndo.runs.map((r) => r.id).join()] : [])];
    if (e.kind === "board" || e.commandOutput || e.peer?.automation || e.peer?.outside) return [...base, e];
    if (e.share?.ids.length) return null;
    if (e.huddleId) {
      const run = huddleBoxes.get(b) ?? [e];
      return [...base, !!onOpenHuddle, run.at(-1)?.at ? timeAgo(run.at(-1)!.at) : "", ...run];
    }
    if (e.peer?.ticketId) return [...base, e, ticketById.get(e.peer.ticketId)?.title];
    if (e.role === "user") return [...base, e, actionsOff, ticket.title, counts.textAfter[b.index], commands, b === seenBlock, claude, caps.rewind];
    const mine = cards.get(e.uuid);
    return [...base, e, simpler.sig(e.uuid), mine ? mine.map((f) => `${f.name}:${f.size}:${f.updatedAt}`).join("|") : "",
      canCopyFile, !!onOpenOutput];
  };
  /** The row that draws a message's text and files; its cards draw them too when there is no text (group gives them a row of their own). */
  const ownRow = (b: Extract<Block, { kind: "entry" }>) => !b.card || !replyText(b.e.text);
  /** Only the run's result line (as after a question form): draws nothing, so no empty bubble and lone face. */
  const isBlank = (b: Block) => b.kind === "entry" && blankReply(b.e, !!cards.get(b.e.uuid)?.length);
  /** One block of the conversation; old = copied history of a branched ticket (shown dimmed); l: its place in its turn. */
  const renderBlock = (b: Block, old: boolean, l: TurnLayout, newest: boolean) => {
    const el = renderEntry(b, old, l, newest);
    if (b.kind !== "entry" || !b.e.setup || !ownRow(b)) return el;
    // The setup Claude asked for (`ckanban ticket setup`): just the row.
    if (b.e.kind === "board" && !b.e.text) return <SetupRow key={b.e.uuid} setup={b.e.setup} old={old} />;
    return <Fragment key={b.e.uuid}><SetupRow setup={b.e.setup} old={old} />{el}</Fragment>;
  };
  const renderEntry = (b: Block, old: boolean, l: TurnLayout, newest: boolean) => {
          const inherited = old ? "inherited" : undefined;
          if (b.kind === "agents") {
            return (
              <Turn key={b.items[0].uuid} start={l.start} at={b.items[0].at} className={inherited}>
                <AgentRows slug={slug} ticketId={ticket.id} items={b.items} old={old} />
              </Turn>
            );
          }
          if (b.kind === "workflows") {
            return (
              <Turn key={b.items[0].uuid} start={l.start} at={b.items[0].at} className={inherited}>
                <WorkflowBlocks slug={slug} ticketId={ticket.id} items={b.items} old={old} />
              </Turn>
            );
          }
          if (b.kind === "tools") {
            return (
              <Turn key={b.items[0].uuid} start={l.start} at={b.items[0].at} className={inherited}>
                <StepsLine items={b.items} live={!old && newest ? stepsLive : false} activity={activity}>
                  <ToolRows slug={slug} ticketId={ticket.id} live={running && !old}
                    items={b.items.map((t) => ({ key: t.uuid, label: t.text, toolUseId: t.toolUseId, error: t.error }))} />
                </StepsLine>
              </Turn>
            );
          }
          const e = b.e;
          if (e.kind === "board" && e.handoff) {
            return <CarriedOn key={e.uuid} slug={slug} ticket={ticket} entry={e} old={old} tries={foldedTries.get(blocks.indexOf(b))?.map(tryCard)} onError={latestError} />;
          }
          if (e.kind === "board" && e.undone) return <UndoneTurn key={e.uuid} slug={slug} ticketId={ticket.id} entry={e} old={old} />;
          if (e.kind === "board" && e.wake) return <WakeNote key={e.uuid} entry={e} old={old} />;
          if (e.kind === "board") {
            return <div key={e.uuid} className={`chat-note${old ? " inherited" : ""}`}><TicketText text={e.text} />{e.at && <span title={fullTime(e.at)}> · {timeAgo(e.at)}</span>}</div>;
          }
          if (e.huddleId) {
            const run = huddleBoxes.get(b) ?? [e];
            // None: shown in the box of the messages before it.
            return run.length ? <ReadHuddle key={e.uuid} entries={run} old={old} onOpen={onOpenHuddle && (() => latest.current.onOpenHuddle?.())} /> : null;
          }
          // People's messages the user sent on: as they wrote them, in the user's place in the conversation.
          if (e.share?.ids.length) return <Fragment key={e.uuid}>{personChat.entry(e)}</Fragment>;
          // A message another ticket's Claude sent: on the left with that ticket's name, never as the user's.
          if (e.peer?.ticketId) {
            return (
              <Turn key={e.uuid} start={l.start} at={e.at} className={`peer-turn${inherited ? ` ${inherited}` : ""}`} style={peerTint(e.peer.ticketId)}
                avatar={<LetterAvatar seed={e.peer.ticketId} name={e.peer.title || e.peer.ticketId} />}
                name={peerName(e.peer.ticketId, e.peer.title)} sub="another ticket">
                <div className="peer-bubble"><Markdown text={e.text} /></div>
              </Turn>
            );
          }
          // A Claude session outside the board (chat_ticket with no board run): on the left with a terminal face.
          if (e.peer?.outside) {
            return (
              <Turn key={e.uuid} start={l.start} at={e.at} className={`peer-turn outside-turn${inherited ? ` ${inherited}` : ""}`}
                avatar={<OutsideAvatar />} name={e.peer.outside} sub="outside the board">
                <div className="peer-bubble"><Markdown text={e.text.split("<ckanban-context")[0].trim()} /></div>
              </Turn>
            );
          }
          // A later item of an automation's thread: on the left with the automation's name, never as the user's.
          if (e.peer?.automation) {
            return (
              <Turn key={e.uuid} start={l.start} at={e.at} className={`peer-turn${inherited ? ` ${inherited}` : ""}`} style={peerTint(`automation:${e.peer.automation}`)}
                avatar={<LetterAvatar seed={`automation:${e.peer.automation}`} name={e.peer.automation} />}
                name={e.peer.automation} sub="automation">
                <div className="peer-bubble"><Markdown text={e.text} /></div>
              </Turn>
            );
          }
          if (e.role === "user") {
            const canGo = !!e.rewind && !old && caps.rewind;
            return (
              <UserMessage key={e.uuid} entry={e.uuid} at={e.at} text={e.text} className={old ? "inherited" : undefined} off={actionsOff} onError={latestError}
                seen={b === seenBlock ? claude : undefined}
                unavailable={!caps.rewind && !old ? gapReason("rewind", claude) : undefined}
                fork={canGo ? { title: ticket.title, run: () => latest.current.forkFrom(e.uuid) } : undefined}
                rewind={canGo ? {
                  later: counts.textAfter[b.index],
                  task: !!ticket.tool,
                  preview: () => api.rewindPreview(slug, ticket.id, e.uuid),
                  apply: (files) => api.rewind(slug, ticket.id, e.uuid, files),
                  onDone: (r) => latest.current.rewound(r),
                } : undefined}>
                <UserText text={e.text} commands={commands} command={e.command} />
              </UserMessage>
            );
          }
          if (e.commandOutput) {
            return (
              <div key={e.uuid} className={`conv-msg ${e.role} command-output${old ? " inherited" : ""}`}>
                <div className="conv-head">
                  <b>Claude Code</b>
                  {e.at && <time className="muted small" dateTime={e.at} title={fullTime(e.at)}>{timeAgo(e.at)}</time>}
                </div>
                <Markdown text={e.text} />
              </div>
            );
          }
          const form = e.questions && formState(b.index);
          // A pending bubble can still fail. Keep the saved picks until the reply reaches the conversation.
          const pendingReply = (form?.state === "answered" || form?.state === "replied") && form.by === undefined;
          const shown = () => simpler.textFor(e.uuid) ?? replyText(e.text);
          if (isBlank(b)) return null;
          const own = ownRow(b);
          return (
            <Turn key={e.uuid} entry={own ? e.uuid : undefined} start={l.start} at={e.at} className={inherited}>
              {!b.card && !!shown() && <div className="reply-text"><Markdown text={shown()} drafts guarded={simpler.textFor(e.uuid) !== null} /></div>}
              {!b.card && replyText(e.text) && (
                <ReplyActions text={shown} simpler={simplifiable(e) ? simpler.link(e.uuid) : undefined}
                  newest={newest} lastOfTurn={l.lastReply} active={simpler.active(e.uuid)} />
              )}
              {b.card && <>
              {e.questions && (
                <QuestionsForm questions={e.questions} answered={form?.state === "answered"} answer={answerOf(b.index)}
                  replaced={replacedBy(b.index)} closed={form?.state === "closed"} why={closedWhy(e.uuid)} skipped={skippedForm(e.uuid)} onReopen={reopenForm(e.uuid)} replied={form?.state === "replied"} onClose={() => closeForm(e.uuid)}
                  disabled={running} onSubmit={(text) => send(text, { draft: false, form: true })}
                  onPreview={onOpenOutput && ((m, step) => onOpenOutput(mockupPath(m), { key: formKey(slug, ticket.id, openKey(b.index) ?? e.uuid), questions: e.questions!, step }))}
                  loadMockup={loadMockup}
                  storageKey={pendingReply ? undefined : formKey(slug, ticket.id, openKey(b.index) ?? e.uuid)} earlier={earlierForm(b.index)} />
              )}
              {e.proposal && (
                <ProposalCard proposal={e.proposal} state={stateOf(e.uuid, e.proposal)}
                  earlier={e.uuid !== newestProposal} folded={foldedPlan(e.uuid, e.proposal)}
                  onUpdate={() => applyProposal(e.proposal!, { uuid: e.uuid })}
                  onStart={canStart && e.uuid === newestProposal ? () => applyProposal(e.proposal!, { uuid: e.uuid, start: true }) : undefined}
                  starting={underway === "start"} onUndo={canUndo ? () => undoProposal(e.uuid) : undefined} onRestore={restoreOf(e.uuid)}
                  keyHint={e === pendingProposal} followUp={followUpOf(e.proposal)} family={familyNote(e.proposal)} />
              )}
              {e.branch && (
                <BranchCard reason={e.branch.reason} here={old} running={running} onOpen={onOpenTicket}
                  branch={tickets.find((t) => t.branchedFrom === ticket.id && !!t.branchPoint && t.branchPoint.at > e.at)}
                  onBranch={() => branchTicket(slug, ticket, onOpenTicket).then(() => {}, (err) => onError(err.message))} />
              )}
              {e.deletion && (
                <DeleteCard onDeleted={onDeleted} slug={slug} ticket={ticket} tickets={tickets} uuid={e.uuid} ids={e.deletion.ids} reason={e.deletion.reason} cancelJobs={e.deletion.cancelJobs} onError={onError} />
              )}
              {e.scheduleDeletion && (
                <ScheduleDeleteCard slug={slug} ticketId={ticket.id} uuid={e.uuid} scheduleId={e.scheduleDeletion.id} reason={e.scheduleDeletion.reason}
                  answered={ticket.scheduleDeleteCards?.[e.uuid]} onError={onError}
                  deletedName={Object.values(ticket.scheduleDeleteCards ?? {}).find((c) => c.state === "deleted" && c.scheduleId === e.scheduleDeletion!.id)?.name} />
              )}
              {e.helperRule && (
                <HelperRuleCard slug={slug} ticketId={ticket.id} uuid={e.uuid} text={e.helperRule.text} reason={e.helperRule.reason}
                  answered={ticket.helperRuleCards?.[e.uuid]} onError={onError} />
              )}
              {e.teammate && (
                <TeammateCard slug={slug} proposal={e.teammate} presets={presets} answered={ticket.teammateCards?.[e.uuid]}
                  onSave={(scope) => saveTeammate(e.uuid, e.teammate!, scope)}
                  onEdit={onOpenTeam && ((scope, draft, isNew) => onOpenTeam({ action: "edit", draft, isNew, scope, card: { ticketId: ticket.id, uuid: e.uuid } }))}
                  onDismiss={() => dismissTeammate(e.uuid)}
                  onOpenTeam={onOpenTeam && ((name) => onOpenTeam({ action: "open", name }))} />
              )}
              {e.squad && (
                <SquadCard slug={slug} ticketId={ticket.id} uuid={e.uuid} proposal={e.squad} presets={presets} answered={ticket.squadCards?.[e.uuid]} old={old}
                  onEdit={onOpenTeam && ((draft, card) => onOpenTeam({ action: "squad", draft, card }))}
                  onOpenTeam={onOpenTeam && (() => onOpenTeam({ action: "squads" }))} onSaved={() => setPresetsVersion((n) => n + 1)} onError={onError} />
              )}
              {e.automation && (
                <AutomationCard slug={slug} ticketId={ticket.id} uuid={e.uuid} proposal={e.automation} saved={ticket.automationCards?.[e.uuid]} onOpenAutomations={openAutomations} onError={onError} />
              )}
              {e.keys && (
                <KeysBox slug={slug} ticketId={ticket.id} uuid={e.uuid} ask={e.keys} answered={ticket.keyCards?.[e.uuid]}
                  old={counts.lastKeys > b.index} onError={onError} />
              )}
              {e.connect && (
                <ConnectBox slug={slug} ticketId={ticket.id} uuid={e.uuid} ask={e.connect} answered={ticket.connectCards?.[e.uuid]}
                  old={counts.lastConnect > b.index} onError={onError} />
              )}
              {e.huddle && (
                <HuddleCard owner={ownerId} slug={slug} ticket={ticket} tickets={tickets} uuid={e.uuid} at={e.at} roster={e.huddle.roster} reason={e.huddle.reason} template={e.huddle.template} maxCostUsd={e.huddle.maxCostUsd} topic={e.huddle.topic}
                  huddle={huddle} old={old} onOpen={() => onOpenHuddle?.()} onError={onError} />
              )}
              </>}
              {own && e.mockups && (
                <div className="chat-mockups">
                  {e.mockups.map((m) => (
                    <button key={m} className="chat-mockup" onClick={() => showOutput?.(`mockups/${m}`)} title={onOpenOutput ? "Preview in the Outputs tab" : `Open ${m}`}>
                      <FileCodeIcon size={14} /> Mockup <b>{m}</b>
                    </button>
                  ))}
                </div>
              )}
              {own && !!cards.get(e.uuid)?.length && (
                <ChatFiles files={cards.get(e.uuid)!} canCopy={canCopyFile}
                  pictureUrl={(f) => `${api.outputUrl(slug, ticket.id, f.name)}?v=${encodeURIComponent(f.updatedAt)}`} onOpen={(n) => latest.current.openReplyFile(n)}
                  onMore={onOpenOutput && ((n) => latest.current.onOpenOutput?.(n))}
                  onCopy={(n) => copyFile(slug, ticket.id, n)} onDownload={(n) => downloadFile(slug, ticket.id, n)} />
              )}
              {own && e.unreadable && (
                <div className="chat-unreadable" role="status">
                  <span>Couldn't read {claude}'s {UNREADABLE[e.unreadable]}.</span>
                  {e.unreadable !== "tickets" && !answeredAfter(b.index) && (
                    <button className="btn small" disabled={running} onClick={() => send(RESEND[e.unreadable as keyof typeof RESEND])}>Resend</button>
                  )}
                </div>
              )}
              {own && e.moved === "planning" && (
                <div className="chat-moved">
                  Moved to <b>Planning</b>: this was a planning request, so nothing was changed. Answer or refine here, then
                  drag the card to In Progress when you want {claude} to do it.
                </div>
              )}
            </Turn>
          );
  };

  /** Another ticket's name on its messages: opens that ticket. */
  const peerName = (id: string, title?: string) => (
    <button type="button" className="link-btn turn-link" onClick={() => latest.current.onOpenTicket(id)}>{ticketById.get(id)?.title ?? title ?? id}</button>
  );

  // A branched ticket: a divider marks where the copied conversation ends.
  const bp = ticket.branchPoint ?? undefined;
  const branchedFrom = ticket.branchedFrom ? tickets.find((t) => t.id === ticket.branchedFrom) : undefined;
  const grouped = group(entries, bp?.at);
  const streaming = !!live || waitingHandoff.length > 0;
  // A message of the user's still on its way ended the turn: the steps and cards before it stay above it.
  const ended = pending.some((p) => !p.steer);
  const { blocks, layout, deferredAt, liveStarts } = chatTimeline(grouped, speaker,
    b => b.kind === "entry" && b.e.role === "assistant" && b.e.kind === "text" && !b.e.commandOutput && !!replyText(b.e.text),
    streaming && !ended, b => before(b.kind === "entry" ? b.e : b.items[0], bp?.at), isBlank);
  const formBlock = openAt < 0 ? -1 : blocks.findIndex((b) => b.kind === "entry" && b.index === openAt && !!b.card);
  formEnds.current = formBlock >= 0 && !ended && !queued.length && blocks.slice(formBlock).every((b) => speaker(b) === "claude");
  // Divider before the first block after the branch point (after all of them while nothing new was said yet).
  const firstNew = bp ? blocks.findIndex((b) => !before(b.kind === "entry" ? b.e : b.items[0], bp.at)) : -1;
  const dividerAt = !bp || page === null || page.start > 0 && firstNew === 0 ? -1 : firstNew < 0 ? blocks.length : firstNew;
  // The user's status notes, tool tickets' results, "with you" steps' messages and the board's grey notes go
  // before the first block that came after them, and only once the conversation and the steps' messages have loaded, so
  // they paint together with the messages instead of first, under the loading line.
  const blockAts = blocks.map(blockAt);
  const ready = page !== null && (stepTalk.loaded && feature.loaded && personChat.loaded || sideWaited);
  const notesAt = placeByTime(feature.status?.saved?.notes ?? [], blockAts, page, ready);
  const resultsAt = placeByTime((ticket.results ?? []).map((r) => ({
    ...r, author: authorOf(r.at, ticketById.get(r.ticketId)),
  })), blockAts, page, ready);
  const { merged, deliveries } = matchUpdates([...resultsAt.values()].flat(),
    entries.filter(e => e.kind === "board" && !before(e, bp?.at)));
  const taskResults = (i: number) => resultsAt.has(i) && <TaskResults
    results={resultsAt.get(i)!.map(r => ({ ...r, delivery: deliveries.get(r) }))}
    seenUntil={lastMineAt} onOpenTicket={onOpenTicket} />;
  const undoAt = placeByTime(runUndo.runs, blockAts, page, ready);
  // Chat guests (@codex, @teammate): the user's line and status while it works, then its answer where it came.
  const guestAt = placeByTime(guestParts(guests.turns), blockAts, page, ready);
  // People in a shared ticket: what they wrote, and who came in.
  const personAt = placeByTime(personChat.rows, blockAts, page, ready);
  const personView = (i: number) => personAt.get(i)?.map(personChat.row);
  const guestView = (i: number) => guestAt.get(i)?.map((p) => <GuestPartView key={`${p.turn.id}-${p.part}`} p={p} ticketAi={claude} load={guests.answers} held={heldTurn} />);
  // The ticket's meeting: who went in, and its answer as one list where it came back.
  const meetingParts = huddle ? [{ at: huddle.createdAt, part: "in" as const }, ...(huddle.closedAt && meetingResult ? [{ at: huddle.closedAt, part: "back" as const }] : [])] : [];
  const meetingAt = placeByTime(meetingParts, blockAts, page, ready);
  const meetingView = (i: number) => meetingAt.get(i)?.map((m) => m.part === "in" ? <MeetingEvent key="meeting-in" huddle={huddle!} /> : (
    <MeetingResultCard key={`meeting-${huddle!.id}`} huddle={huddle!} result={meetingResult!} open={found !== null} busy={running || stopping} onSeen={setResultOnScreen}
      onFix={(text) => void send(text, { draft: false })} onRead={() => onOpenHuddle?.()}
      onSummary={meetingResult!.summary && onOpenOutput ? () => onOpenOutput(meetingResult!.summary!) : undefined} />
  ));
  const undoCards = (i: number) => undoAt.get(i)?.map((r) => (
    <Turn key={r.id} start={false} avatar={null} className="no-av">
      <RunUndoCard slug={slug} ticketId={ticket.id} run={r} onChange={runUndo.set} />
    </Turn>
  ));
  // The board's done checks, each where it happened (its start while it runs).
  const checks = ticket.doneChecks ?? [];
  const checksAt = placeByTime(checks.map((c, n) => ({ ...c, at: c.state === "running" ? c.startedAt ?? c.at : c.at, n })), blockAts, page, ready);
  const checkView = (i: number) => checksAt.get(i)?.map((c) => (
    <DoneCheckCard key={`check-${c.n}-${c.at}`} slug={slug} ticketId={ticket.id} check={c} last={c.n === checks.length - 1} running={running} onError={onError} />
  ));
  // Each run's "Try this" (or the warning that it named nothing), after that run's last reply.
  // An earlier chat's own "Try this" goes inside it (EarlierChat), not loose before it.
  const foldAt = new Set(blocks.flatMap((b, i) => (b.kind === "entry" && b.e.kind === "board" && b.e.handoff ? [i] : [])));
  const { main: triesAt, folded: foldedTries } = splitFolded(placeByTime(ticket.tryIts ?? [], blockAts, page, ready), foldAt);
  const tryCard = (t: TryIt) => <TryItCard key={`try-${t.at}`} item={t} outputs={files} outputDir={ticket.outputDir} changed={changedWith(t.at, runUndo.runs)} />;
  const tryView = (i: number) => triesAt.get(i)?.map(tryCard);
  // Each run's "Ideas Claude didn't act on", after that run's last reply.
  const ideasAt = placeByTime(ideaGroups(ticket.ideas ?? []), blockAts, page, ready);
  const ideasView = (i: number) => ideasAt.get(i)?.map((g) => (
    <IdeasCard key={`ideas-${g.at}`} slug={slug} ticketId={ticket.id} ideas={g.ideas} cards={ticket.ideaCards} onOpenTicket={onOpenTicket} onError={onError} />
  ));
  // The ticket's one offer to save its steps as a snippet, after the reply that finished the work (`at` comes with it).
  const offer = ticket.snippetOffer;
  const offerAt = placeByTime(offer?.at ? [{ at: offer.at }] : [], blockAts, page, ready);
  const offerView = (i: number) => offerAt.has(i) && <SnippetOfferCard slug={slug} ticketId={ticket.id} offer={offer!} onError={onError} />;
  // The messages an AI has ready for someone else, each after the reply that offered it; "Send all" follows the last waiting one.
  const { at: sendsAt, last: lastSend } = placeSendCards(ticket.sendCards ?? [], (cards) => placeByTime(cards, blockAts, page, ready), ready && page ? blocks.length : null, blocks.map(speaker), useHeldPlaces());
  const sendView = (i: number) => sendsAt.get(i)?.map((c) => (
    <Fragment key={c.id}>
      <SendCard slug={slug} ticket={ticket} card={c} running={running} outputs={sendOutputs} onShow={landOnCard} onOpenFile={openSendFile} onError={onError} />
      {c.id === lastSend && <SendAll slug={slug} ticketId={ticket.id} cards={ticket.sendCards!} onError={onError} />}
    </Fragment>
  ));
  // A step's messages in a row form one labelled block.
  type Note = { kind: "note"; at: string; ticketId: string; text: string; file?: string; late?: string; guess?: string | null };
  type Side = Note | { kind: "step"; at: string; step: StepInfo; msgs: StepMsg[] };
  const sideItems: (Note | { kind: "msg"; at: string; m: StepMsg })[] = [
    // The meeting's answer card says what the board's line about it says; a late note goes when its run ends.
    ...(ticket.boardNotes ?? []).filter((n) => !(meetingResult && n.huddleId === huddle?.id) && stillLate(n, ticket, tickets)).map((n) => ({ kind: "note" as const, ...n })),
    ...stepTalk.messages.map((m) => ({ kind: "msg" as const, at: m.at, m })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const sideAt = new Map<number, Side[]>();
  for (const [i, items] of placeByTime(sideItems, blockAts, page, ready)) {
    const list: Side[] = [];
    for (const it of items) {
      if (it.kind === "note") {
        // The board's note comes when a task's run ends, just after the message it is about: it goes before that
        // task's card, as its heading.
        const prev = list.at(-1);
        if (prev?.kind === "step" && prev.step.id === it.ticketId) list.splice(list.length - 1, 0, it);
        else list.push(it);
        continue;
      }
      const step = stepTalk.steps.find((x) => x.id === it.m.stepId);
      if (!step) continue;
      const prev = list.at(-1);
      if (prev?.kind === "step" && prev.step.id === step.id) prev.msgs.push(it.m);
      else list.push({ kind: "step", at: it.at, step, msgs: [it.m] });
    }
    sideAt.set(i, list);
  }
  // A huddle's read messages with nothing shown between them are one box.
  const besides: ReadonlyMap<number, unknown[]>[] = [notesAt, resultsAt, undoAt, checksAt, triesAt, ideasAt, offerAt, sendsAt, sideAt, guestAt, personAt, meetingAt];
  const huddleBoxes = huddleRuns(blocks, (i) => i === dividerAt || i === deferredAt || !!layout[i].divider || besides.some((m) => m.get(i)?.length),
    (b) => b.kind !== "entry" || !!b.e.setup || !(isBlank(b) || merged.has(b.e)));
  const newestOf = new Map(stepTalk.messages.map((m) => [m.stepId, m.uuid]));
  // A task waiting on the user shows one short card where its newest message is; its earlier messages are one line each.
  // The task's chat itself opens in the side sheet.
  const sideView = (i: number) => sideAt.get(i)?.map((x) => {
    if (x.kind === "note") {
      if (x.late) return <LateNote key={`note-${x.ticketId}-${x.at}`} note={x} />;
      // A closed huddle's line opens its summary in Outputs.
      const file = x.file;
      return <div key={`note-${x.ticketId}-${x.at}`} className="chat-note board-note"><QuestionText as="span" text={shortNote(x.text, tickets.find((t) => t.id === x.ticketId)?.title)} />
        {file && showOutput && <> <button className="link-btn" onClick={() => showOutput(file)} title={onOpenOutput ? `Open ${file} in Outputs` : `Open ${file}`}>Read the summary</button></>}
        <span title={fullTime(x.at)}> · {timeAgo(x.at)}</span></div>;
    }
    const newest = x.msgs.some((m) => newestOf.get(x.step.id) === m.uuid);
    const open = (el: HTMLElement) => openSheet(x.step.id, el);
    return newest && x.step.waiting
      ? <TaskCard key={`step-${x.msgs[0].uuid}`} slug={slug} step={x.step} msgs={stepTalk.messages.filter((m) => m.stepId === x.step.id)} onOpen={open} onError={onError} onSent={stepTalk.reload} />
      : <TaskTrail key={`step-${x.msgs[0].uuid}`} step={x.step} msgs={x.msgs} newest={newest} onOpen={open} />;
  });
  // "N waiting on you" above the message box: waiting tasks, other tasks the status says need the user, this chat's form.
  const selfForm = openAt < 0 ? null : { question: entries[openAt].questions![0].question };
  const waiting: WaitingItem[] = ticket.main || feature.status ? waitingItems({
    steps: stepTalk.steps, messages: stepTalk.messages,
    needsYou: (feature.status?.facts.needsYou ?? []).map((n) => {
      const t = tickets.find((x) => x.id === n.id);
      return { id: n.id, title: t?.title ?? n.title, why: t?.userWait };
    }),
    selfForm, headerLinksForm: !!onFormCount, statusWaiting: feature.status?.saved?.waiting,
  }) : [];
  const pickWaiting = (it: WaitingItem, opener: HTMLElement) => {
    if (it.kind === "task") return openSheet(it.id, opener);
    if (it.kind === "status") return onOpenTasks?.();
    showOpenForm("center");
  };
  // Scrolls to the open questions form and rings it for a moment ("N waiting on you" and the "Answer N questions" chip).
  const showOpenForm = (block: ScrollLogicalPosition) => {
    const form = openFormEl();
    if (!form) return;
    flash(form, block);
    form.querySelector<HTMLElement>("input, textarea, button")?.focus({ preventScroll: true });
  };
  /** Scroll to a part of the chat and ring it for a moment. */
  const flash = (el: HTMLElement, block: ScrollLogicalPosition | null) => {
    // The ring first: its scroll margin keeps the ring in view when the form lands at the top.
    el.classList.remove("attn-flash");
    void el.offsetWidth;
    el.classList.add("attn-flash");
    if (block) el.scrollIntoView({ block, behavior: reducedMotion() ? "auto" : "smooth" });
    setTimeout(() => el.classList.remove("attn-flash"), 2200);
  };
  const newestReply = layout.findLastIndex((_, i) => {
    const b = blocks[i];
    return b.kind === "entry" && !b.card && b.e.role === "assistant" && b.e.kind === "text" && !b.e.commandOutput && !!replyText(b.e.text);
  });
  // Rows after the saved conversation (sent messages, the reply being written, the working row) continue Claude's turn
  // only when Claude spoke last.
  let tail = !liveStarts && blocks.length ? speaker(blocks[blocks.length - 1]) : "";
  const tailStart = () => {
    const start = tail !== "claude";
    tail = "claude";
    return start;
  };
  const stalled = running && stallWait(ticket) ? ticket.stalled!.minutes : null;
  // While the newest block is a group of steps, its steps line is the one live line; the working row shows only before
  // the first step, between steps and replies, and when the run has gone quiet. A message of the user's shown after the
  // saved conversation (sent after Stop, sent again from unsent, or held for Claude's next step) makes those steps an
  // earlier reply's: the working row then shows under that message.
  const { stepsLive, workingRow } = liveProgress({
    running, streaming, lastBlock: grouped.at(-1)?.kind,
    userAfter: userAfterSaved(pending, queued, entries), waitingOn: waitingIdle(ticket.waitingOn, ticket.lastActivity), stalled: !!stalled,
  });
  // The ring around the avatar of the turn Claude works in.
  useWorkingRing(scroller, running || !!live);
  // The user's own messages the board still holds, as bubbles at the end of the chat.
  const userQueued = queued.filter((q) => fromUser(q) && !heldByReply(q, pending) && !inSession(q, entries));
  // "Seen by Claude" under the user's newest message once Claude has taken it (it works or answered after it), while
  // nothing of the user's is still on its way.
  const lastUser = blocks.findLastIndex((b) => b.kind === "entry" && speaker(b) === "user" && !b.e.wake);
  const seenBlock = lastUser >= 0 && !pending.length && !userQueued.length
    && (running || !!live || blocks.slice(lastUser + 1).some((b) => speaker(b) === "claude")) ? blocks[lastUser] : undefined;
  // Quick reply buttons: only under the newest reply, once Claude's turn has ended and nothing newer was sent.
  const quickBlock = newestReply >= 0 ? blocks[newestReply] : undefined;
  const quickEntry = quickBlock?.kind === "entry" ? quickBlock.e : undefined;
  const quickShown = quickEntry ? quickReplies({
    replies: quickEntry.replies,
    later: blocks.slice(newestReply + 1).map(speaker),
    busy: running || stopping || !!live || waitingHandoff.length > 0 || pending.length > 0 || userQueued.length > 0 || !!ticket.interrupted?.partial,
    old: before(quickEntry, bp?.at),
  }) : [];
  // What the desk's bar on top says in amber: a questions form waits, or the board says Claude asked something or its run
  // waits on the user, while nothing is on its way (stripRules.ts). It takes the "Answer N questions" chip and the
  // phone's "Your turn" line, which would say the same thing.
  const asks = needsYou({
    busy: running || stopping || !!live || waitingHandoff.length > 0 || pending.length > 0 || userQueued.length > 0,
    openQuestions: openCount, att: ticket.attention,
  });
  const need = onNeed ? asks : null;
  // The bar's button names what the user will do ("Add keys", "Connect a service", "See what Claude needs"): the
  // attention's own button words; "Answer" for a questions form.
  const needGoal = need?.to === "chat" ? attentionGoal(ticket.attention) : null;
  // While ready answers show, the next step is an answer: Start work waits (it stays in the ticket's sheet).
  const turnBarShown = !need && !!turnBar && !(turnBar.start && quickShown.length > 0);
  // Try again sends once: off until the run shows, or the message couldn't go out.
  const tryAgain = {
    run: () => void send(RETRY),
    off: stopping || pending.length > 0 || userQueued.some((q) => q.state !== "unsent") || images.uploading || images.interrupted,
  };
  const barRetries = turnBarShown && !!turnBar?.retry;
  // Only a plain question or a block waits on words typed in the message box; keys or a service
  // are answered in their own box in the chat, where an opening phone keyboard would only cover it.
  const needTyped = need?.to === "chat"
    && (ASKED_IN_WORDS.has(ticket.attention?.label ?? "") || (ticket.attention?.kind === "blocked" && ticket.attention.label === "Blocked"));
  // Opened to reply: once the chat is here, the cursor goes in the box, for a question asked in words or a new reply. A form or ready
  // answers are answered where they stand, a touch keyboard would cover the question, and a field in use keeps the cursor.
  useEffect(() => {
    if (!onWrite || !page) return;
    onWrite();
    if (phone || isTouch() || openCount || quickShown.length || !(ticket.attention?.kind === "reply" || ASKED_IN_WORDS.has(ticket.attention?.label ?? ""))) return;
    if (document.querySelector(".overlay") || document.activeElement?.matches("input, textarea, select, [contenteditable=true]")) return;
    composer.current?.focus({ preventScroll: true });
  }, [!!onWrite, !!page]);
  const answerNeed = () => {
    if (need?.to === "form" && openFormEl()) return showOpenForm("start");
    if (need?.to === "chat" && toSend) return showCard(toSend);
    if (need?.to === "chat" && boxKind) return showBox(boxKind);
    // Claude's ask in the chat (the attention's own targets, newest match), then the message box for a typed answer.
    const el = needGoal?.targets.filter((t) => t !== ".composer")
      .map((t) => [...(scroller.current?.querySelectorAll<HTMLElement>(t) ?? [])].at(-1)).find(Boolean);
    if (el) flash(el, "center");
    else toBottom();
    if (needTyped) composer.current?.focus({ preventScroll: true });
  };
  /** The meeting's answer, when nothing else is asked. */
  const showFound = () => {
    const el = scroller.current?.querySelector<HTMLElement>(".dk-result");
    if (el) flash(el, "center");
  };
  // A phone's bar gets its Check, Add keys or Connect a service while that card or box is out of view (a box also while
  // the messages it is in aren't loaded). A computer has that button at the side.
  const sendPlace = toSend && [...sendsAt].find(([, l]) => l.some((c) => c.id === toSend))?.[0];
  const [sendOnScreen, setSendOnScreen] = useState(true);
  useEffect(() => {
    const root = scroller.current;
    const el = !phone ? null : toSend ? root?.querySelector(`[data-send-card="${CSS.escape(toSend)}"]`)
      : boxKind ? [...(root?.querySelectorAll(OPEN_BOX[boxKind]) ?? [])].at(-1) : null;
    if (phone && page && boxKind && !el) return setSendOnScreen(false);
    if (!root || !el || typeof IntersectionObserver === "undefined") return setSendOnScreen(true);
    const io = new IntersectionObserver((l) => setSendOnScreen(l.at(-1)!.isIntersecting), { root, rootMargin: inSight });
    io.observe(el);
    return () => io.disconnect();
  }, [phone, toSend, boxKind, sendPlace, blocks.length, entries.length, page === null, inSight]);
  const needNow: Omit<ChatNeed, "answer"> | null = need
    ? { detail: need.detail, label: needGoal?.button === REPLY ? "Answer" : needGoal?.button ?? "Answer", onScreen: need.to === "form" ? formOnScreen : !(toSend || boxKind) || sendOnScreen, found: null }
    : onNeed && found ? { detail: "", label: "See them", onScreen: resultOnScreen, found } : null;
  const answerRef = useRef(answerNeed);
  answerRef.current = need ? answerNeed : showFound;
  const needKey = needNow ? JSON.stringify(needNow) : "";
  useEffect(() => {
    onNeed?.(needKey ? { ...JSON.parse(needKey), answer: () => answerRef.current() } : null);
    return () => onNeed?.(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needKey]);
  // The docked fox row: Claude works and its typing bubble ([data-live-line]) is scrolled out of view. The same words
  // as the bubble: the newest steps' summary, or the working row's activity.
  const lastBlock = blocks.at(-1);
  const liveSteps = stepsLive && lastBlock?.kind === "tools" ? stepsSummary(lastBlock.items, stepsLive, activity) : null;
  const dockLine = liveSteps
    ? { action: liveSteps.text ?? LIVE_THINKING, meta: liveSteps.step, since: stepsLive === "step" ? lastBlock?.kind === "tools" ? lastBlock.items.at(-1)?.at : undefined : undefined, stalled: false }
    : workingRow ? { action: stalled ? `No output for ${stalled} min` : plainActivity(activity) ?? LIVE_THINKING, meta: undefined, since: ticket.runStartedAt, stalled: !!stalled }
    : null;
  const docked = dockShown({ working: running, hasLiveLine: !!dockLine, liveInView });
  // Watch the bubble again whenever it may be a new element (a new step group, a sent message, the run starting).
  useEffect(() => {
    const root = scroller.current;
    const line = dockLine ? root?.querySelector("[data-live-line]") : null;
    if (!root || !line || typeof IntersectionObserver === "undefined") return setLiveInView(true);
    let later: ReturnType<typeof setTimeout> | undefined;
    const onScreen = () => {
      const a = line.getBoundingClientRect();
      const b = root.getBoundingClientRect();
      return a.bottom > b.top && a.top < b.bottom - covers;
    };
    const io = new IntersectionObserver((list) => {
      const e = list.at(-1);
      clearTimeout(later);
      // A new message redraws the bubble: the old one, gone from the page, reports "not in view" before the new one is
      // watched. Only a bubble still on the page that stays out of view for a moment brings the row up.
      if (!e || !e.target.isConnected) return;
      if (e.isIntersecting) return setLiveInView(true);
      later = setTimeout(() => {
        if (line.isConnected && !onScreen()) setLiveInView(false);
      }, DOCK_AFTER_MS);
    }, { root, rootMargin: `0px 0px ${-covers}px` });
    io.observe(line);
    return () => {
      clearTimeout(later);
      io.disconnect();
    };
  }, [!!dockLine, stepsLive, workingRow, blocks.length, pending.length, queued.length, page === null, covers]);
  // A tap on the docked row: back to the live bubble. When the typing bubble's step list is open, the bubble heads that
  // list, so the bottom of the chat is the end of the list, not the bubble: fold the list first, then the bubble is
  // the last thing in the chat again and the row goes away.
  const toLive = () => {
    const list = scroller.current?.querySelector("[data-live-line]")?.closest("details");
    if (list?.open) list.open = false;
    toBottom(true);
  };
  // An AI that reads messages only between turns (Gemini, Grok): Send now ends its turn early.
  const waitsForTurn = (q: QueuedMessage) => running && !caps.steer && q.state !== "unsent" && !q.slash && !editable(q);
  // A message the user takes back goes into the box again, unless something new is typed there.
  const takeBack = (text: string) => { if (!draft.trim()) intoBox(text, { typed: text, noRestart: true }); };
  // The box as it is now, for an Undo pressed later: this chat may show another ticket by then, or be closed.
  const boxNow = useRef<MessageBox | null>(null);
  useLayoutEffect(() => {
    boxNow.current = { key: uploadKey, text: draft, put: takeBack };
    return () => { boxNow.current = null; };
  });
  const discardMine = (q: QueuedMessage) => {
    const key = uploadKey;
    const gone = discard(q.id);
    if (q.state === "held") takeBack(q.text);
    else void gone.then((ok) => { if (ok) offerDiscarded({ id: q.id, key, text: q.text }, () => boxNow.current); });
  };
  const heldTurn = {
    now: (t: { id: string }) => void api.sendQueued(slug, ticket.id, t.id).catch((e) => onError(e.message)),
    back: (t: { id: string; text: string }) => void api.discardQueued(slug, ticket.id, t.id).then(() => takeBack(t.text), (e) => onError(e.message)),
  };
  const userBubble = (q: QueuedMessage) => {
    tail = "user";
    return (
      <div key={q.id} className="me-wrap">
      <div className={`conv-msg user pending${editable(q) ? " unsent" : ""}${editing?.id === q.id && editable(q) ? " editing" : ""}`}>
        {editing?.id === q.id && editable(q) ? (
          <>
            <textarea className="queued-edit" rows={3} autoFocus value={editing.text}
              onChange={(e) => setEditing({ id: q.id, text: e.target.value })}
              onFocus={(e) => e.target.setSelectionRange(e.target.value.length, e.target.value.length)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  cancelEdit();
                } else if (enterSends(e)) {
                  e.preventDefault();
                  saveEdit();
                }
              }} />
            <div className="queued-actions">
              <button className="btn primary small" disabled={!editing.text.trim()} onClick={saveEdit}>Save<KeyHint keys="↵" /></button>
              <button className="btn ghost small" onClick={cancelEdit}>Cancel<KeyHint keys="Esc" /></button>
            </div>
          </>
        ) : (
          <>
            <UserText text={q.text} commands={commands} />
            {waitsForTurn(q) && (
              <div className="queued-actions">
                <button className="btn small" disabled={stopping} title={`Ends ${claude}'s current turn now, so it reads this next`}
                  onClick={() => api.sendQueued(slug, ticket.id, q.id).catch((e) => onError(e.message))}>Send now</button>
              </div>
            )}
            {editable(q) && (
              <div className="queued-actions">
                {q.state === "held" && <button className="btn small" disabled={stopping} title={`${claude} starts now and reads it; it rests again when its credit is still used up`}
                  onClick={() => api.deskTryNow(slug, ticket.id).catch((e) => onError(e.message))}>Try now</button>}
                <button className="btn small" onClick={() => setEditing({ id: q.id, text: q.text })}>Edit</button>
                {q.state === "unsent" && (
                  <button className="btn primary small" disabled={stopping}
                    onClick={() => api.sendQueued(slug, ticket.id, q.id).catch((e) => onError(e.message))}>Send</button>
                )}
                <button className="btn ghost small" onClick={() => discardMine(q)}>{q.state === "held" ? "Take back" : "Discard"}</button>
              </div>
            )}
          </>
        )}
      </div>
      <div className="me-meta">{q.state === "unsent" ? `Not sent · ${claude} was stopped before reading it` : (
        <>
          <ClockIcon size={12} aria-hidden />
          {q.state === "held" ? `Waits · ${claude} reads this ${ticket.desk?.restsTill ? `at ${clockAt(ticket.desk.restsTill)}` : "when it is back"}`
            : running ? (q.slash || !caps.steer ? `Queued · runs after ${claude}'s current turn` : `Queued · ${claude} reads it at its next step`)
            : ticket.slotWait ? "Queued · starts when the other ticket is done with the folder" : "Queued · the board restarts soon; your message is sent right after (at most 2 minutes)"}
        </>
      )}</div>
      </div>
    );
  };
  const divider = bp && (
    <div key={`branch-${bp.at}`} className="branch-divider" role="separator">
      <BranchIcon size={12} /> copied from {branchedFrom
        ? <button className="link-btn" onClick={() => onOpenTicket(branchedFrom.id)}>{branchedFrom.title}</button>
        : bp.sourceTitle} · <time dateTime={bp.at} title={fullTime(bp.at)}>{new Date(bp.at).toLocaleDateString(undefined, { day: "numeric", month: "short" })}</time>
    </div>
  );

  const restsHere = ticket.desk?.state === "rest" || ticket.desk?.state === "pick";
  const wait = draftWait(draft, sits, restsHere ? ticket.desk?.restsTill : null, deskOptions?.options.map(o => ({ ...o, who: botName(o.who) })) ?? [], callers);
  const waitsFor = wait && !personChat.to(draft) ? `@${wait.who} reads this at ${clockAt(wait.at)}` : null;
  // The box's own words for the desk's state, unless it shapes a plan, steers a run or stands beside an open form.
  const nowView = deskView(ticket, ai.id, { phone, now: Date.now(), need: asks, handle: botName });
  // Who the box talks to, by its handle (a teammate, or the AI itself).
  const sitter = nowView.who && !nowView.unnamed ? `@${nowView.who}` : claude;
  const boxSays = refine || (running && caps.steer) || (formWaiting && !running && !restsHere) ? null : boxWords(nowView, ticket.desk, phone, Date.now(), quiet);
  const toolNoteMore = withYouTool(ticket)
    ? "This step talks to you in its feature's chat too; what you say here or there goes straight to it."
    : "What you say here is passed to it.";
  // The "+" menu: after Photo and File, @ Snippet and / Skill (typed at the caret, the picker opens), then the
  // old-chat line when the next message re-reads a lot (it opens the Context panel).
  const plusExtras: MenuItem[] = [
    ...(sideChats && running ? [{ label: "Side question", icon: <ChatIcon />, sub: `${sitter} keeps working and doesn’t see it`, title: "Ask about this ticket in a side chat",
      off: caps.aside ? undefined : gapReason("aside", aiName), onSelect: () => { setAside(true); requestAnimationFrame(() => composer.current?.focus({ preventScroll: true })); } }] : []),
    { label: "Mention or snippet", icon: <kbd className="sheet-kbd">@</kbd>, title: "Mention a teammate or insert a saved snippet", onSelect: () => typeTrigger("@") },
    ...(caps.slashCommands && commands?.length ? [{ label: "Skill", icon: <kbd className="sheet-kbd">/</kbd>, title: "Pick a skill or command", onSelect: () => typeTrigger("/") }] : []),
    // Another AI has no / menu: the row stays, greyed, with the reason under it.
    ...(!caps.slashCommands ? [{ label: "Skill", icon: <kbd className="sheet-kbd">/</kbd>, off: gapReason("slashCommands", claude), onSelect: () => {} }] : []),
    ...(caps.contextPanel && old && old.tokens > OLD_LINE_MIN_TOKENS
      ? [{ label: old.phoneLine, icon: <ClockIcon />, title: `${old.title} Tap to see what fills ${claude}'s memory.`, onSelect: () => setContextLocal(Date.now()) }]
      : []),
  ];
  const drawRow = (b: Block, i: number) => {
    const first = b.kind === "entry" ? b.e : b.items[0];
    const old = before(first, bp?.at);
    const author = authorOf(first.at ?? "", authors);
    const newest = b.kind === "tools" ? i === blocks.length - 1 : i === newestReply;
    return (
      <Fragment key={b.kind === "entry" && b.card ? `${first.uuid}-card` : first.uuid}>
        {notesAt.get(i)?.map((nt) => <StatusNoteView key={nt.at} text={nt.text} />)}
        {taskResults(i)}
        {undoCards(i)}
        {checkView(i)}
        {tryView(i)}
        {ideasView(i)}
        {offerView(i)}
        {sendView(i)}
        {sideView(i)}
        {guestView(i)}
        {personView(i)}
        {meetingView(i)}
        {i === dividerAt && divider}
        {layout[i].divider && <TimeDivider label={layout[i].divider!} />}
        {/* Drawn again only when its deps change (see blockDeps). */}
        {!merged.has(first) && <ChatTeammate.Provider value={author ? { handle: author, name: nameOf(author) } : null}><MemoBlock deps={blockDeps(b, old, layout[i], newest)} render={() => renderBlock(b, old, layout[i], newest)} /></ChatTeammate.Provider>}
        {i === newestReply && quickShown.length > 0 && (
          <Turn start={false} avatar={null} className="no-av">
            <QuickReplies key={quickEntry!.uuid} replies={quickShown} onTap={(t) => send(t, { draft: false })} onEdit={editQuick} />
          </Turn>
        )}
      </Fragment>
    );
  };

  return (
    <ChatTeammate.Provider value={ownerId ? { handle: ownerId, name: claude } : null}>
    <div className="chat ticket-chat floats">
      {/* Another AI than Claude: one line on what this ticket can't do; a tap opens the reason for each. */}
      {!inDrawer && ai.id !== "claude" && <AiNote name={aiName} caps={caps} />}
      {/* A log for screen readers, but quiet: replies are announced once by ReplyAnnouncer, not chunk by chunk. */}
      <div className="chat-log" data-conversation={entries.length ? "" : undefined} ref={scroller} role="log" aria-live="off" aria-label="Conversation"
        onScroll={(e) => {
          const { gap, movedUp } = noteScroll(e.currentTarget);
          setJump((j) => jumpAfterScroll(gap, j, movedUp && !holding.current));
        }}>
        {page === null && <div className="muted"><span className="spinner" /> Loading the conversation…</div>}
        {loadError && (
          <div className="banner error inline load-error" role="alert">
            Couldn't load the conversation: {loadError}{" "}
            <button className="link-btn" onClick={reload}>Retry</button>
          </div>
        )}
        {page && page.start > 0 && (
          <button className="btn ghost small load-earlier" onClick={loadEarlier} disabled={loadingEarlier}>
            {loadingEarlier ? "Loading…" : `Load earlier (${page.start} more)`}
          </button>
        )}
        {empty && (
          <div className="chat-empty">
            {ticket.tool && ticket.status === "backlog" ? (
              // A task isn't shaped in Planning: it waits for the user (Start this task) or its main ticket's plan.
              <>
                <p><b>Waiting to start.</b> {TASK_START_HINT[taskStart(ticket) ?? "waits"]}</p>
                {ticket.waitsForStart && (
                  <button className="btn" disabled={!!underway} onClick={() => sendStatus(slug, ticket, "ready").catch((e) => { if (!(e instanceof NotStarted)) onError(e.message); })}>
                    {underway === "start" ? "Starting…" : "Start this task"}
                  </button>
                )}
              </>
            ) : ticket.status === "backlog" ? (
              <>
                <p><b>Parked.</b> Move it to Planning when you want {claude} to help shape it: it will ask a few questions, then propose a clear title and description.</p>
                <button className="btn" disabled={!!underway} onClick={() => sendStatus(slug, ticket, "planning").catch((e) => onError(e.message))}>
                  {underway === "plan" ? "Moving…" : "Move to Planning"}
                </button>
              </>
            ) : ticket.status === "planning" ? (
              <>
                {/* Only shown if the automatic start didn't happen (e.g. session was open in a terminal). */}
                {ticket.fromLink?.picture ? (
                  <>
                    <p><b>Nobody has looked at the picture yet.</b> Let {claude} look at it and suggest what to do, or say what you want below.</p>
                    <button className="btn" onClick={() => send("Look at the picture and suggest what to do next.")}>Look at the picture</button>
                  </>
                ) : ticket.fromLink ? (
                  <>
                    <p><b>The link isn't read yet.</b> Let {claude} read it and suggest what to do, or say what you want below.</p>
                    <button className="btn" onClick={() => send("Read the link and suggest what to do next.")}>Read the link</button>
                  </>
                ) : (
                  <>
                    <p><b>Shape this ticket with {claude}.</b> Describe your idea below, or let {claude} start the interview.</p>
                    <button className="btn" onClick={() => send("Help me refine this ticket. Interview me about what's unclear, then propose an improved title and description.")}>
                      Start the interview
                    </button>
                  </>
                )}
              </>
            ) : (
              <p className="muted">{nowView.who ? <>No conversation yet. Move the card to In Progress to let {sitter} work on it, or send a message.</> : "No conversation yet. Choose a teammate to start."}</p>
            )}
          </div>
        )}
        {/* One keyed list: a row that moves to the other side of the reply being written keeps its state (a note being typed). */}
        {[...blocks.slice(0, deferredAt).map(drawRow),
        <Fragment key="beside">
        {dividerAt === blocks.length && divider}
        {notesAt.get(blocks.length)?.map((nt) => <StatusNoteView key={nt.at} text={nt.text} />)}
        {taskResults(blocks.length)}
        {undoCards(blocks.length)}
        {checkView(blocks.length)}
        {tryView(blocks.length)}
        {ideasView(blocks.length)}
        {offerView(blocks.length)}
        {sendView(blocks.length)}
        {sideView(blocks.length)}
        {guestView(blocks.length)}
        {personView(blocks.length)}
        {meetingView(blocks.length)}
        </Fragment>,
        <Fragment key="live">
        {/* Replies sent while Claude wasn't working are part of the timeline: plain bubbles, before Claude's reply. */}
        {pending.filter((p) => !p.steer).map((p, i) => {
          tail = "user";
          return (
            <UserMessage key={i} text={p.text} sending={!handedOver(p, running)} seen={handedOver(p, running) ? claude : undefined} off={null} onError={onError}>
              <UserText text={p.text} commands={commands} />
            </UserMessage>
          );
        })}
        {/* A board event pill, then the cut-off reply as a new turn under it. */}
        {ticket.interrupted?.partial && (() => {
          tail = "claude";
          return (
            <>
              <div className="chat-note">Cut off by a board restart · {running ? "continuing below" : "resumes when the board is back"}</div>
              <Turn start className="interrupted">
                <div className="reply-text"><Markdown text={ticket.interrupted.partial} drafts /></div>
              </Turn>
            </>
          );
        })()}
        {waitingHandoff.filter((h) => liveView(h.text).text || liveView(h.text).preparing).map((h) => (
          <Turn key={h.at} start={tailStart()} className="live">
            {liveView(h.text).text && <div className="reply-text"><Markdown text={liveView(h.text).text} drafts /></div>}
            {liveView(h.text).preparing && <div className="preparing-line"><span className="live-action">{liveView(h.text).preparing}</span></div>}
          </Turn>
        ))}
        {live && (
          <Turn start={tailStart()} className="live">
            <div aria-busy="true">
              {liveView(live).text && <div className="reply-text writing"><Markdown text={liveView(live).text} drafts /></div>}
              {liveView(live).preparing && <div className="preparing-line"><span className="live-action">{liveView(live).preparing}</span></div>}
            </div>
          </Turn>
        )}
        </Fragment>,
        ...blocks.slice(deferredAt).map((b, i) => drawRow(b, deferredAt + i))]}
        <ReplyAnnouncer live={!!live} />
        <SignInPauseBanner slug={slug} ticket={ticket} onError={onError} place="chat" />
        {!running && ticket.outcome === "stopped" && blocks.length > 0 && speaker(blocks[blocks.length - 1]) === "claude" && !pending.length && (
          <div className="chat-note stopped">Stopped</div>
        )}
        {pending.filter((p) => p.steer && !queued.some((q) => q.text === p.text)).map((p, i) => {
          tail = "user";
          return (
          <div key={i} className="me-wrap">
            <div className="conv-msg user pending"><UserText text={p.text} commands={commands} /></div>
            {/* The board handed it to the run: Claude has it before it starts thinking, so no "Sending…" then. */}
            {handedOver(p, running)
              ? <div className="me-meta me-receipt"><CheckIcon size={14} aria-hidden /> Seen by {claude}</div>
              : <div className="me-meta">Sending…</div>}
          </div>
          );
        })}
        {waitingBoxes(queued).map((b) => {
          tail = "peer";
          return <WaitingHuddle key={b.key} box={b} ai={claude} steer={caps.steer} stopping={stopping} onOpen={onOpenHuddle} onError={onError}
            onSend={(id) => api.sendQueued(slug, ticket.id, id)} onDiscard={(id) => api.discardQueued(slug, ticket.id, id)} />;
        })}
        {queued.filter((q) => (q.peer && !fromHuddle(q)) || (q.from && !inSession({ ...q, text: fromTicket(q.text)?.text ?? q.text }, entries))
          || (q.automation && !inSession({ ...q, text: fromAutomation(q.text)?.text ?? q.text }, entries))
          || (q.outside && !inSession(q, entries))).map((q) => {
          const body = q.from ? fromTicket(q.text)?.text ?? q.text : q.automation ? fromAutomation(q.text)?.text ?? q.text : q.text.split("<ckanban-context")[0].trim();
          const state = q.state === "queued" ? q.automation ? `queued · ${claude} reads this once its current reply ends` : `queued · ${claude} reads this ${caps.steer ? "at its next step" : "after its current turn"}` : `not sent · ${claude} was stopped before reading it`;
          tail = "peer";
          return (
            <Turn key={q.id} start className={`pending peer-turn${q.outside ? " outside-turn" : ""}`}
              style={q.outside ? undefined : peerTint(q.from ? q.from.ticketId : q.automation ? `automation:${q.automation.name}` : "board")}
              avatar={q.from ? <LetterAvatar seed={q.from.ticketId} name={q.from.title} />
                : q.automation ? <LetterAvatar seed={`automation:${q.automation.name}`} name={q.automation.name} />
                : q.outside ? <OutsideAvatar /> : <LetterAvatar seed="board" name="Board" />}
              name={q.from ? peerName(q.from.ticketId, q.from.title) : q.automation ? q.automation.name : q.outside ? q.outside.host : "From the board"}
              sub={q.from ? `another ticket · ${state}` : q.automation ? `automation · ${state}` : q.outside ? `outside the board · ${state}` : state}>
              <div className="peer-bubble"><Markdown text={body} /></div>
              {q.state === "unsent" && (
                <div className="queued-actions">
                  <button className="btn primary small" disabled={stopping}
                    onClick={() => api.sendQueued(slug, ticket.id, q.id).catch((e) => onError(e.message))}>Send</button>
                  <button className="btn ghost small"
                    onClick={() => api.discardQueued(slug, ticket.id, q.id).catch((e) => onError(e.message))}>Discard</button>
                </div>
              )}
            </Turn>
          );
        })}
        {!running && ticket.outcome === "limit" && restsHere && <DeskEvent time={ticket.desk?.since}>{claude} ran out of credit{ticket.desk?.since ? ` at ${clockAt(ticket.desk.since)}` : ""}</DeskEvent>}
        {/* Held for Claude: sent while it works, or waiting for a slot or a restart. */}
        {userQueued.filter((q) => q.state === "queued" || q.state === "held").map(userBubble)}
        {/* Under the messages Claude is answering (the reply's own, steering ones, ones sent again after Stop). */}
        {workingRow && ticket.fromLink && ticket.status === "planning" && !live && !entries.some((e) => e.role === "assistant" && e.kind === "text") && (
          <div className="chat-note">{ticket.fromLink.picture ? "Looking at the picture" : "Reading the link"}. You can close this: {claude} asks for you on the board when it is ready.</div>
        )}
        {workingRow && (
          <WorkingRow start={tailStart()} startedAt={ticket.runStartedAt} stalled={stalled} activity={activity}>
            {stalled && <StallActions slug={slug} ticket={ticket} onError={onError} small />}
          </WorkingRow>
        )}
        {/* Left unsent by Stop: Claude isn't answering these, so they stay at the bottom until sent or discarded. */}
        {userQueued.filter((q) => q.state === "unsent").map(userBubble)}
        {!running && ticket.recovery && <RecoveryBanner slug={slug} ticket={ticket} onError={onError} />}
        {!running && !ticket.recovery && ticket.error && ticket.outcome !== "limit" && !ticket.error.startsWith("corrupt") && (
          failedRun(ticket)
            ? <ErrorTurn error={ticket.error} why={failedLine(ticket.error)} onRetry={barRetries ? undefined : tryAgain.run} retryDisabled={tryAgain.off} />
            : <ErrorTurn error={ticket.error} onRetry={() => send(RETRY)} retryDisabled={stopping} />
        )}
        {!running && ai.id === "claude" && (
          <ModelWarningBanner warning={ticketModelWarning(ticket)}
            onSwitch={(model) => api.updateTicket(slug, ticket.id, { model }).catch((e) => onError(`Not saved: ${e.message}`))} />
        )}
        {!inDrawer && ticket.notice && (
          <div className="banner info inline notice" role="status">
            <span>{ticket.notice}</span>
            <button className="icon-btn" aria-label="Dismiss" title="Dismiss"
              onClick={() => api.updateTicket(slug, ticket.id, { notice: null }).catch((e) => onError(e.message))}><CloseIcon size={12} /></button>
          </div>
        )}
        {/* Not before the chat it is about is here; page is set (empty) when it can't be loaded. */}
        {page !== null && turnBarShown && turnBar?.inline && turnBar.render(null, null)}
        {/* Sticky inside the log, so it floats just above the composer. */}
        {chip && !onFormCount && !need && (
          <button className="form-chip" onClick={() => showOpenForm("start")} aria-label={`${chip}: scroll up to the questions form`}>
            <ArrowUpIcon size={14} /><span>{chip}</span>
          </button>
        )}
      </div>
      <div className="chat-over" ref={over}>
      <div className="chat-jump">
        {waiting.length > 0 && <WaitingButton items={waiting} onPick={pickWaiting} />}
        {jump && !docked && <JumpLatest fresh={jump.fresh} onClick={() => toBottom()} />}
        <AskAbout log={scroller} box={composer} setDraft={setDraft} />
      </div>

      {ticket.terminalOpen && !running && caps.terminal && (
        <div className="composer-warn">
          Also open in your terminal: type in one place at a time.{" "}
          <button className="link-btn small" aria-expanded={showWarnDetails} onClick={() => setShowWarnDetails((v) => !v)}>
            {showWarnDetails ? "Less" : "Why?"}
          </button>
          {showWarnDetails && (
            <div className="composer-warn-more">
              Sending here works, but if you type in both places at once the two conversations can get mixed up.
            </div>
          )}
        </div>
      )}
      {hiddenTool(ticket) && (
        // Phones: one line ("In charge: <feature>"); the rest is in its tooltip.
        <div className="tool-note" role="note" title={phone ? toolNoteMore : undefined}>
          {phone ? (ticket.mainTicket
            ? <>In charge: <button className="link-btn" onClick={() => onOpenTicket?.(ticket.mainTicket!.id)}>{ticket.mainTicket.title}</button></>
            : "Its feature is in charge of this.")
          : <>{ticket.mainTicket
            ? <><button className="link-btn" onClick={() => onOpenTicket?.(ticket.mainTicket!.id)}>{ticket.mainTicket.title}</button> is in charge of this.</>
            : "Its feature is in charge of this."} {toolNoteMore}</>}
        </div>
      )}
      {undo && !running && (
        <UndoBar info={undo} off={actionsOff} task={!!ticket.tool} onError={onError} onUndone={undoRewound}
          putBack={(text) => send(text, { draft: false, bar: true })}
          sendOff={images.uploading || images.interrupted ? "Wait until what you attached is in" : null}
          undo={(files) => api.undoRewind(slug, ticket.id, files)} />
      )}
      {undone && !undo && <UndoneNote line={undone} onClose={() => setUndone(null)} />}
      {turnBarShown && !turnBar?.inline && turnBar?.render(barForForm ? () => showOpenForm("start") : null, barRetries ? tryAgain : null)}
      {docked && dockLine && <DockedLive {...dockLine} onTap={toLive} />}
      {waitsFor && <p className="dk-reads" role="status"><ClockIcon size={14} aria-hidden />{waitsFor}</p>}
      {running && !!ticket.waitingOn?.length && <BackgroundBar tasks={ticket.waitingOn} />}
      <SendRecovery failure={failure} retry={retry} dismiss={dismiss} focus={() => composer.current?.focus()}
        disabled={stopping || images.uploading || images.interrupted} />
      <SeenByPeople people={personChat.people} />
      <ChatComposer speechDraft={setDraft} phone={phone} target={composer} images={images} draft={draft} setDraft={(text) => typeBox(text)}
        running={running} stopping={stopping} onStop={stop} onSend={aside ? () => void askAside() : submit} sendOff={stopping || asking}
        extra={plusExtras} hint={<KeyHint keys="/" />} pickers={<>{snippets.popup}{slash.popup}</>}
        aside={aside ? { off: () => { setAside(false); composer.current?.focus({ preventScroll: true }); }, busy: asking } : null}
        field={{
          disabled: stopping,
          readOnly: asking,
          "aria-label": aside ? `Ask ${sitter} a side question` : running && caps.steer ? `Steer ${sitter}` : `Message ${sitter}`,
          onFocus: () => setBoxFocus(true),
          placeholder: aside ? "Ask about this ticket" : boxSays ? boxSays : formWaiting && !running ? (phone ? "Or reply here…" : `Or reply to ${sitter} here instead…`)
            : running && caps.steer ? `Steer ${sitter}…` : refine && !running && newestReply < 0 ? "Describe your idea…" : quiet ? "Reply in this ticket" : `Message ${sitter}${personChat.people.length === 1 ? ` or @${personChat.people[0].name}` : ""}`,
          ...(slash.aria ?? snippets.aria ?? {}),
          onSelect: () => { snippets.handlers.onSelect(); slash.handlers.onSelect(); },
          onBlur: () => { setBoxFocus(false); snippets.handlers.onBlur(); slash.handlers.onBlur(); },
          onKeyDown: (e) => {
            if (slash.onKeyDown(e)) return;
            if (snippets.onKeyDown(e)) return;
            if (aside && e.key === "Backspace" && !asking && !e.currentTarget.selectionStart && !e.currentTarget.selectionEnd) {
              e.preventDefault();
              return setAside(false);
            }
            // ↑ in an empty composer fixes the last message Claude hasn't received yet.
            const last = queued.filter((q) => fromUser(q) && editable(q)).at(-1);
            if (e.key === "ArrowUp" && !draft && last && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
              e.preventDefault();
              setEditing({ id: last.id, text: last.text });
              return;
            }
            if (enterSends(e)) {
              e.preventDefault();
              if (aside) void askAside();
              else submit();
            }
          },
        }}
        warning={askingOld && old ? (
          <div className="old-chat-ask" role="alert" title={old.title}>
            <span>{old.ask}</span>
            <button className="btn primary small" onClick={submit}>Send anyway</button>
            <button className="btn small" onClick={sendFresh}>Send in a fresh chat</button>
          </div>
        ) : asideError?.text === draft && <div className="form-error" role="alert">{asideError.why}</div>}
        meta={caps.contextPanel && old && old.tokens > OLD_LINE_MIN_TOKENS && (
          <button className="muted small composer-hint composer-old" title={`${old.title} Click to see what fills ${claude}'s memory.`}
            onClick={() => setContextLocal(Date.now())}>{old.line}</button>
        )}
        context={(caps.contextPanel || caps.contextTotal) && <ContextChip slug={slug} kind="ticket" id={ticket.id} ai={claude}
          openRequest={Math.max(contextRequest, contextLocal)} />}
      />
      </div>
      {sheetTask && (
        <TaskSheet slug={slug} task={sheetTask} onClose={sheet.close} onOpenFull={() => onOpenTicket(sheetTask.id)}>
          <Chat key={sheetTask.id} slug={slug} ticket={sheetTask} tickets={tickets} onOpenTicket={onOpenTicket} onError={onError} boardAi={boardAi} quiet={quiet} />
        </TaskSheet>
      )}
    </div>
    </ChatTeammate.Provider>
  );
}

export function AiNote({ name, caps }: { name: string; caps: ProviderCapabilities }) {
  const gaps = aiGaps(caps);
  if (!gaps.length) return <div className="ai-note" role="note">{aiNoteText(name, caps)}</div>;
  return (
    <details className="ai-note" role="note">
      <summary>{aiNoteText(name, caps)}</summary>
      <ul>{gaps.map((g) => <li key={g}>{gapReason(g, name)}</li>)}</ul>
    </details>
  );
}
