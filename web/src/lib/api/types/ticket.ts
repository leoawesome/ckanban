import type { ProviderId } from "../../models";
import type { HuddleLine } from "../../../features/board/cardState";
import type { Status } from "../../../features/board/columns";
import type { SameFilesOther } from "../../../features/board/sameFiles";
import type { BigChange } from "../../../features/board/bigChange";
import type { RunStepsSummary } from "../../../features/board/runSteps";
import type { TicketKind } from "../../../features/family/family";
import type { PrAutoFix, PrStatus, TicketPr } from "../../../features/ticket/prText";
import type { Desk } from "./desk";
import type { BrowserPick, TicketDevices } from "./browsers";
import type { PlanUsed } from "./usage";
import type { GuestDesk, GuestTurn } from "./guests";
import type { ConnectCard, QueuedMessage, SessionSummary } from "./chat";
import type { ResultCard, ShareJob, ShareLink, TicketLink } from "./files";
import type { Attention, HelperRuleCardState } from "./helper";
import type { SquadCardState, TeammateCardState } from "./huddle";
import type { ScheduleDeleteCardState } from "./schedules";

export type { PrAutoFix, PrCheck, PrStatus, TicketPr } from "../../../features/ticket/prText";
/** limit: the run hit the Claude usage/spend limit (see Ticket.limit). */
export type Outcome = null | "done" | "blocked" | "failed" | "stopped" | "needs_input" | "limit";
export type TicketMode = "interview" | "auto";

/** Start work on a Backlog ticket nobody shaped yet goes through the Planning interview first. */
export function startWorkTarget(t: Ticket): "planning" | "ready" {
  // A task is never shaped in Planning: its main ticket wrote it, and starting it runs it.
  if (t.tool) return "ready";
  const untouched = !t.refineStarted && !t.interviewed && t.runCount === 0 && !t.workdir && !t.sessionStarted;
  return t.status === "backlog" && untouched ? "planning" : "ready";
}

export type Workspace = "worktree" | "folder";

/** What a rewind did: messages and files feed "Rewound: N messages and M files went back."; undo: it can be undone. */
/** A file undo or redo left as it is now, and why (plain words). */
export interface RunUndoKept { path: string; why: string }
/** A run that edited a folder without version history in place (GET .../run-undo, contracts/api.md "Undo a run"). */
export interface RunUndo {
  id: string;
  run: number;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  costUsd?: number;
  /** Another ticket edited the same folder during this run: the list may hold its changes too. */
  overlapped: boolean;
  state: "ready" | "undone" | "redone" | "nothing" | "unavailable" | "expired";
  /** Why it can't be undone (unavailable). */
  why?: string;
  count?: number;
  files?: { path: string; change: "added" | "changed" | "deleted" }[];
  kept?: RunUndoKept[];
  /** Files the last undo or redo put back. */
  done?: number;
}
export interface RunUndoResult { run: RunUndo; done: string[]; kept: RunUndoKept[] }
export interface RewindResult { text: string; restored: number; messages: number; files: number; undo: boolean; filesSaved?: boolean }
/** Whether the last rewind can be undone (blocked: why not) and what it would bring back. */
export interface RewindUndoState { available: boolean; blocked: string | null; messages: number; files: number; filesSaved: boolean }
/** What Undo rewind brought back. filesReason: why files didn't come back (the rewind changed none, couldn't save them first, or chat only was asked). */
export interface UndoRewindResult { messages: number; files: number; filesRestored: boolean; filesReason: "unchanged" | "not-saved" | "skipped" | null }

export interface FollowUp { dueAt: string; note: string; cancelOnReply: boolean; setAt: string; missedAt?: string | null; wait?: FollowUpWait | null }
/** What a follow-up waits for (dueAt is then the latest moment). blind: why the board can't look at the pull request now. */
export interface FollowUpWait { kind: string; title?: string; number?: number; blind?: string; happened?: { what: string; at: string } }
export interface FollowUpLogEntry {
  at: string;
  kind: "set" | "woke" | "cancelled" | "replied" | "missed";
  dueAt?: string;
  note?: string;
  by?: "user" | "claude" | "reply";
  /** The kind of thing it waited for, on a follow-up that named one. */
  waited?: string;
  /** On "woke": what happened ("The board restarted"); none when its time came. */
  event?: string;
  run?: number;
  costUsd?: number;
}

export interface FeatureStatusNote {
  at: string;
  text: string;
  delivered?: boolean;
}

/** GET …/status: the feature's saved status (Claude's words, the user's notes) and the board's facts, as sections. */
export interface FeatureStatus {
  topId: string;
  title: string;
  feature: boolean;
  saved: { updatedAt: string; claudeAt?: string | null; notes?: FeatureStatusNote[]; prNotes?: Record<string, string>; goal?: string; done?: string; broken?: string; waiting?: string; next?: string } | null;
  facts: {
    size: number;
    groups: { id: string; title: string; kind: string | null; total: number; counts: Record<string, number>; settled: boolean }[];
    loose: { total: number; counts: Record<string, number> };
    rounds: { id: string; title: string; passed: number; problem: number; open: number }[];
    broken: { id: string; title: string; state: string; reason?: string }[];
    /** Missing from an older server. */
    paused?: { id: string; title: string; resumeAt: string | null; auto: boolean }[];
    needsYou: { id: string; title: string }[];
    prs: { url: string; number: number | null; state: "open" | "merged" | "closed" | "unknown"; ticketId: string; ticketTitle: string; note?: string }[];
    /** The feature's saved changes, newest first (history), or the files changed in a folder without one; file: the full list. */
    changes?: { kind: "history" | "files"; items: { id?: string; text: string }[]; file?: string } | null;
    /** Sub-features of this feature, one line each: their own state and status headline. */
    subFeatures?: { id: string; title: string; state: string; headline?: string }[];
  };
  sections: { key: string; label: string; text: string }[];
  path: string;
}

export interface FamilyViewRow {
  id: string;
  depth: number;
  parent: string | null;
  model: string | null;
  effort: string | null;
  costUsd: number;
  needsYou: boolean;
  summary: string | null;
  finishedAt: string | null;
  report: boolean;
  /** The task's live plan (null when its runs kept none). */
  runPlan?: RunPlan | null;
  /** The task's run tool time (its plan's live step split). */
  runTools?: RunTools | null;
}

/** One step of a run's live plan (`set_plan`). added: put in after the run's first list. */
export interface RunPlanItem {
  text: string;
  state: "todo" | "doing" | "done" | "dropped";
  added?: true;
  /** When the step first turned doing (or, ticked done at once, when the previous step ended). */
  startedAt?: string;
  /** When it was ticked done or dropped. */
  endedAt?: string;
  /** The run's tool time (runTools.ms) when the step started. */
  toolsAt?: Record<string, number>;
  /** What the step's tools took by kind (ms), once it ended; the rest of its time was the model. */
  tools?: Record<string, number>;
}

/** The run's tool time so far by kind (ms), kept while a run works, and the call on now. */
export interface RunTools {
  run: string | null;
  ms: Record<string, number>;
  open: { kind: string; since: string } | null;
}

/** The live checklist a run keeps: its steps, when it last changed, and which run wrote it. */
export interface RunPlan {
  items: RunPlanItem[];
  at: string;
  runStartedAt: string | null;
}

export interface Ticket {
  id: string;
  title: string;
  status: Status;
  mode?: TicketMode;
  interviewed?: boolean;
  sessionStarted?: boolean;
  /** The next run starts a new chat (Start a fresh chat), so the old one's size doesn't matter. */
  freshSession?: boolean;
  refineStarted?: boolean;
  order: number;
  sessionId: string | null;
  worktree: string | null;
  workdir?: string | null;
  branch: string | null;
  /** HEAD of the board's folder at the ticket's first run there (its Changes base without a worktree). */
  baseSha?: string | null;
  /** The main PR: the newest open one, else the newest. Merge & done and the PR box work on it. */
  prUrl: string | null;
  /** Every PR the ticket's runs reported, oldest first. Missing on old tickets: prUrl is their only PR. */
  prs?: TicketPr[] | null;
  /** Last fetched PR status; stale when pr.url differs from prUrl. */
  pr?: PrStatus | null;
  /** The board's automatic sends of the current PR's failed checks (at most 2 per PR); missing until the first. */
  prAutoFix?: PrAutoFix | null;
  outcome: Outcome;
  lastActivity: string | null;
  /** Assignment time and permanent teammate ID, when known. */
  teammateAt?: string | null;
  teammate?: string | null;
  /** It waits in Ready for its AI (a schedule's pick, or its teammate rests; `nobody`: no AI
   * is signed in); `why` in plain words; `userSet`: the user picked `resetAt`. */
  waitsForAi?: { provider: string; why: string; resetAt?: string | null; since?: string; desk?: boolean; nobody?: boolean; userSet?: boolean } | null;
  /** Who works at this desk and in what state (contracts/api.md "The desk"). */
  desk?: Desk;
  /** When lastActivity last changed (the run's latest step). */
  lastActivityAt?: string | null;
  /** Claude's own short note for the card ("did X, next is Y"), written with the `set_note` tool; kept after the run. */
  runNote?: string | null;
  /** When runNote was written. */
  runNoteAt?: string | null;
  /** The run's live plan (`set_plan`): kept after the run, replaced by the next run's. */
  runPlan?: RunPlan | null;
  /** Older runs' plans, newest first. */
  runPlanHistory?: RunPlan[] | null;
  /** The run's tool time so far (runs that made a tool call), split into each plan step's time. */
  runTools?: RunTools | null;
  lastRunAt: string | null;
  /** When the current run or chat reply started (live elapsed time on the card). */
  runStartedAt?: string | null;
  /** The background tasks the run started that still run (also while it answers a new message); null once none are left. */
  waitingOn?: { id: string; description: string; startedAt: string }[] | null;
  runCount: number;
  error: string | null;
  /** Non-fatal heads-up about how the ticket runs (e.g. no worktree yet); dismissible. */
  notice?: string | null;
  /** Model set for this ticket with /model (overrides the board's). */
  model?: string | null;
  /** Full model id the last run really used ("claude-sonnet-5-5"), from its first event. */
  lastModel?: string | null;
  /** The model the last run asked for when Claude said it doesn't exist (a retired version); null after a run that worked. */
  modelGone?: string | null;
  /** Reasoning effort set for this ticket (overrides the board's). */
  effort?: string | null;
  /** Which AI works the ticket; missing or null: inherited (its kind's "Who does tasks" row for a task, else its main ticket's, else the board's, else Claude). */
  provider?: ProviderId | null;
  /** The AI of the ticket's conversation, saved when its first conversation started; the ticket's AI can't change after that. */
  conversationProvider?: ProviderId | null;
  /** Ultracode for this ticket (true/false), or null for the board's. */
  ultracode?: boolean | null;
  /** Chats the ticket left behind (a fresh chat, a hand-off to another AI), oldest first. */
  earlierSessions?: EarlierSession[];
  /** Handed to another AI and its new chat hasn't started yet (the summary goes with its first prompt). */
  handoffPending?: boolean | null;
  /** A run called a claude.ai connector (Connections): another AI can't use them. */
  usedConnections?: boolean | null;
  /** Chrome for its runs: a deviceId from the Browsers window, "ask", or null (the ticket above it, else the board). */
  chrome?: string | null;
  /** The Chrome a ticket above it picked (a tool step follows its main ticket's); null: the board's. */
  chromeAbove?: string | null;
  /** Browsers for its runs with notes (wins over chrome); null: the ticket above it, else the board's. */
  browsers?: BrowserPick[] | null;
  /** The browser list a ticket above it set; null: the board's. */
  browsersAbove?: BrowserPick[] | null;
  /** Created by this schedule. */
  scheduleId?: string | null;
  /** Created by this one-time scheduled job. */
  jobId?: string | null;
  /** Created by an automation from an event in another service: where to open it. */
  source?: { provider: string; label: string; url: string; loopId: string } | null;
  /** Planner ticket whose chat proposed this one. */
  parentId?: string | null;
  /** Ticket this one was branched from (copy of its conversation and committed code). */
  branchedFrom?: string | null;
  /** When it was branched: conversation entries before this are the copied history. */
  branchPoint?: { at: string; sourceTitle: string } | null;
  /** The ticket whose chat card made this one (follow-up work asked for there after it ran). */
  madeFrom?: string | null;
  /** Ticket this one is part of (its family's parent, see family.ts); "chat": that ticket's chat created it. */
  partOf?: string | null;
  /** What the ticket is for (family.ts TicketKind); missing on old tickets. */
  kind?: TicketKind | null;
  /** A main ticket: the user's conversation; tool tickets in its family do the work. */
  main?: boolean;
  /** A tool ticket: made by Claude inside a main ticket's family; reports to its parent. */
  tool?: boolean;
  /** A task waiting in Backlog for the user or its main ticket to start it (its plan doesn't start it on its own). */
  waitsForStart?: boolean;
  /** "Show on board": a task that also gets a card (its Your turn and needs-you still go to its main ticket's chat). */
  showOnBoard?: boolean | null;
  /** Tool tickets' results, shown in this chat as cards. */
  results?: ResultCard[];
  /** Grey board notes in this chat (a "with you" step started waiting; a huddle closed, with `file`: its summary in the
   * outputs; `late`: a run takes longer than usual, with the new `guess`); they never wake Claude by themselves. */
  boardNotes?: { at: string; ticketId: string; text: string; huddleId?: string; file?: string; late?: string; guess?: string | null }[];
  /** A main ticket: its tool tickets working now (the card shows In progress meanwhile). */
  familyWorking?: number;
  /** A main ticket: its steps (tool tickets) running now; a card in Done or Backlog shows In progress meanwhile. */
  stepsRunning?: number;
  /** A main ticket: what its card shows of the family (tool tickets have no card). */
  familyCard?: FamilyCardInfo | null;
  /** A tool ticket: the main ticket it works for (a "with you" card's chip, the chat's note). */
  mainTicket?: { id: string; title: string } | null;
  /** A sub-feature (a main ticket linked under another ticket): the feature it is part of, for its "Part of …" chip. */
  subFeatureOf?: { id: string; title: string } | null;
  /** A test ticket's result. */
  verdict?: "passed" | "problem" | null;
  /** On a feature's top ticket: when its "Where we are" status last changed. */
  statusAt?: string | null;
  /** When its last run or chat reply ended. */
  runEndedAt?: string | null;
  partOfVia?: "chat" | null;
  /** A parent the board suggests for this ticket; the panel offers Link / Not related. */
  parentSuggestion?: { id: string; reason: string } | null;
  /** Claude comes back to this ticket at dueAt (follow_up); missedAt: it came due while the board was off, the user decides. */
  followUp?: FollowUp | null;
  /** Follow-ups set, woken, cancelled and replied to, oldest first. */
  followUpLog?: FollowUpLogEntry[];
  /** Set while a follow-up's run goes: event is what woke it (none: its time came). */
  followUpRun?: { returnTo: string; event?: string } | null;
  /** Claude stopped following up, and why (shown on the card until a new follow-up is set). */
  followUpStopped?: { at: string; reason: string } | null;
  seenAt?: string | null;
  /** Where it was before it moved from Review/Done back to Planning or Backlog. */
  reopenedFrom?: { status: Status; outcome: Outcome } | null;
  /** Short name siblings use in dependsOn. */
  planKey?: string | null;
  /** Title of the chat proposal it was created from: its card still finds it after a rename. */
  proposedAs?: string | null;
  /** Siblings (ticket id or planKey) a running plan finishes before starting this one. */
  dependsOn?: string[];
  /** Shared devices it expects to use (e.g. chrome-whatsapp): a hint only, its run takes them while it uses them. */
  needs?: string[];
  /** The user's labels for finding related tickets (e.g. "post"), lowercase. */
  tags?: string[];
  /** Tags Claude suggested: shown dashed until the user keeps (moves to tags) or drops each one. */
  suggestedTags?: string[];
  /** Line comments sent from the Changes tab, each waiting for Claude ("sent"), fixed or still open, with Claude's note. */
  review?: SentComment[] | null;
  /** Shared devices its run uses now (since when) and the ones it waits for; null when neither. */
  devices?: TicketDevices | null;
  /** Its run (or a huddle helper on it) reached a sign-in page in a board browser and waits for the user to sign in. */
  signInPause?: SignInPause | null;
  /** It would start now, but another ticket is editing the board's folder in place (board setting "One ticket at a time in my folder" on). */
  folderWait?: boolean;
  /** A main ticket's card: a task of it with no card of its own waits for the folder (same setting). */
  taskFolderWait?: boolean;
  /**
   * Its run changes the board's folder in place while `others` other running tickets do too (board setting "One ticket
   * at a time in my folder" off). `offer`: the folder has no version history and this is the newest of those cards,
   * so it offers to turn version history on for `path`.
   */
  folderShare?: { others: number; offer: boolean; /** The board turns version history on once these tickets finish. */ pending?: boolean; path?: string } | null;
  /**
   * Its copy of the folder changes files that other active tickets' copies (In Progress or Review, another family)
   * change too: who, and the shared files (the first 8, `moreFiles` more). Null when it shares none.
   */
  sameFiles?: { others: SameFilesOther[] } | null;
  /** The ticket's whole change after its last run that may change files (lock and generated files left out). */
  changeSize?: { lines: number; files: number; at: string } | null;
  /** Set while `changeSize.lines` is past the board's `reviewLimit` and the ticket isn't Done. */
  bigChange?: BigChange | null;
  /** What the newest run that used a tool did (counts; GET .../run-steps has the lists). */
  runSteps?: RunStepsSummary | null;
  /** A plan child waiting on the user (questions, a proposal to apply, in Planning); the plan won't start it. */
  userWait?: string | null;
  /** Set once this ticket's plan was started: the board runs its children unattended. */
  plan?: Plan | null;
  /** Messages Claude has not read yet (sent while it worked, or the one that started its reply); "unsent" ones were cut off by Stop. */
  queued?: QueuedMessage[];
  /** Chat messages a Claude session outside the board sent with chat_ticket (the newest 30): shown on the left with
   *  host ("Claude Code", "Claude desktop" or "Claude"), never as the user's. text: the message's first 2000 characters.
   *  qid: its queued message's id; out: when that message left the queue (read by Claude). */
  outsideIn?: { at: string; text: string; host: string; qid?: string; out?: string }[];
  /** A reply a daemon restart cut off; the board resumes it. partial: what Claude had written so far. */
  interrupted?: { at: string; partial?: string; held?: boolean } | null;
  /** A chat reply waiting for the folder (another ticket edits it in place): shown queued in In Progress. */
  slotWait?: { at: string; from: { status: Status; outcome: Outcome } } | null;
  /** Its run's start and, with enough past runs of its kind, when it is probably over (`features/board/finishTime.ts`).
   *  after: a reply shows its time only from then on. */
  finishTime?: { kind: string; from: string; after?: string; by?: string; late?: string; guess?: string } | null;
  /** The run has sent no output for the board's stall time: Stop, Keep waiting or Restart. */
  stalled?: { at: string; minutes: number } | null;
  /** Set with outcome "limit": when it resets and whether the board sends "continue" then. */
  limit?: {
    resetAt?: string; auto: boolean; capped?: boolean; at: string; message: string;
    provider?: ProviderId;
  } | null;
  /** false: automatic continues after the usage limit are off for this ticket. */
  autoContinue?: boolean;
  /** Tracking only: on the board, never in Need me and never alerted, until turned off (a follow-up still comes). */
  tracking?: { on: true; since: string; wokeAt?: string; seenAt?: string } | null;
  /** The user's per-ticket skip of the board's done check. */
  skipDoneCheck?: boolean | null;
  /** The board's done checks of this ticket, oldest first (contracts: ticket.schema.json doneChecks). */
  doneChecks?: DoneCheck[];
  /** The last finished run's thing to try (empty text: it changed files but named none); null once a later run has none. */
  tryIt?: TryIt | null;
  /** Every run's thing to try, oldest first, the newest 20 (the chat shows each where it happened). */
  tryIts?: TryIt[];
  /** Messages the user sent to chat guests (@codex, @teammate), newest 30; their answers come from GET .../guests. */
  guestTurns?: GuestTurn[];
  /** The guests that joined this ticket, by key (AI id or teammate name). */
  guests?: Record<string, GuestDesk> | null;
  /** Changes runs left alone because the ticket didn't ask for them, oldest first, the newest 30 (contracts: ideas). */
  ideas?: Idea[];
  /** The user's answer to each idea, by its id: made into a Backlog ticket, or dismissed. */
  ideaCards?: Record<string, IdeaCard>;
  /** The reusable way of working the user described here, one plain line (contracts: wayOfWorking). */
  wayOfWorking?: string;
  /** The ticket's one offer to save its steps as a snippet. */
  snippetOffer?: SnippetOffer;
  /** Messages an AI has ready for someone else, oldest first: every open one and the newest that are over. */
  sendCards?: SendCard[];
  /** Made from a link alone (or, with `picture`, from a picture without a title): its address, and the name the board or the teammate last gave the ticket. */
  fromLink?: { url: string; title: string; picture?: true; renamedAt?: string; said?: boolean; asked?: true } | null;
  /** The shape check is on: runs show a rough version and wait for the user's look before the details (standalone tickets). */
  shapeCheck?: boolean | null;
  /** The last run's shape check, waiting for the user; null once a later run ends without one. */
  shape?: ShapeCheck | null;
  /** Every shape check, oldest first, the newest 10 (the chat shows each where it happened). */
  shapeChecks?: ShapeCheck[];
  /** API-equivalent $ so far (In Progress and Review cards; null otherwise). */
  costUsd?: number | null;
  /** Plan % so far, where costUsd is set (5-hour and weekly, helpers included); null until the board worked it out. */
  planUsed?: PlanUsed | null;
  /** Its run is a working run (not a Planning chat or a reply). */
  holdsSlot?: boolean;
  /** 📌 Pinned to the top of its column since then (newest first); the server clears it at Done. */
  pinnedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  /** When it was moved to Done (kept until it is finished again, so only read it on a Done ticket). */
  doneAt?: string | null;
  body: string;
  running?: boolean;
  ticketPaused?: boolean;
  /** Linked session currently open in a terminal. */
  terminalOpen?: boolean;
  /** The last run's error has a one-click fix: Start fresh session (session_missing) or Take over here (session_open). */
  recovery?: "session_missing" | "session_open" | null;
  resumeCommand?: string | null;
  session?: SessionSummary | null;
  /** Why the ticket is waiting on you ("Your turn"), computed by the server. */
  attention?: Attention | null;
  /** Snoozed from the Inbox: what it waits for and until when (attention is null meanwhile). */
  snoozed?: { attention: Attention; until: string } | null;
  /** Older tickets can still host a room opened before restart. */
  autoHuddle?: { state: string } | null;
  /** Its own huddle is working (its own run isn't, and it asks nothing of the user): the card shows its huddle line. */
  huddleBusy?: boolean;
  /** While huddleBusy: helpers working now and in the huddle, and its open findings (cardState.ts huddleLineText). */
  huddleLine?: HuddleLine | null;
  /** Output files published as claude.ai pages from the Share menu, one link per file. */
  shareLinks?: ShareLink[];
  /** Artifacts and share links, newest first (src/board/links.ts). */
  links?: TicketLink[];
  /** Teammate cards in the chat the user answered, by entry uuid (src/core/types.ts). */
  teammateCards?: Record<string, TeammateCardState>;
  /** Squad cards in the chat the user answered, by entry uuid. */
  squadCards?: Record<string, SquadCardState>;
  /** Schedule delete cards in the chat the user answered, by entry uuid (src/core/types.ts). */
  scheduleDeleteCards?: Record<string, ScheduleDeleteCardState>;
  /** Helper rule cards (propose_helper_rule) the user answered, by entry uuid (src/core/types.ts). */
  helperRuleCards?: Record<string, HelperRuleCardState>;
  /** Automation cards in the chat the user saved (by entry uuid). */
  automationCards?: Record<string, { loopId: string; at: string }>;
  /** Key boxes (ask_keys) answered, by entry uuid: the names saved, or self for "I'll do it myself". */
  keyCards?: Record<string, { saved: string[]; self?: boolean; at: string }>;
  /** Connect boxes (ask_connection) answered, by entry uuid: connected, or skipped by the user. */
  connectCards?: Record<string, ConnectCard>;
  /** Question forms closed without an answer, by entry uuid (questionForms.ts ClosedForms). */
  closedForms?: Record<string, { at: string; by?: "user" | "task"; taskId?: string; run?: string; sessionId?: string }>;
  /** The last proposal card write (rust/board/crates/data/src/tickets/proposal_write.rs): uuid is the card that wrote it (Undo puts
   *  `before` back), skipped the newest card that didn't write because the description was edited since. */
  cardWrite?: {
    uuid?: string; at: string; text: string; title?: string; before?: { title: string; body: string };
    /** The text from before the first card, kept across cards: the newest written card's Restore original. */
    original?: { title: string; body: string };
    /** The user renamed the ticket: cards keep their title. */
    keptTitle?: boolean;
    undone?: string; restored?: boolean; skipped?: { uuid: string; why: "edited" }; same?: string;
    /** Set by Start work's own write (the cardWrite it replaced, null: none): Not now takes it back exactly. */
    prev?: unknown;
  } | null;
  /** Made by Automations → Set up with Claude. */
  automationSetup?: boolean;
  /** Share menu publishes in progress (or the last one's error), per output file. */
  shareJobs?: ShareJob[];
  /** Absolute path of the ticket's outputs folder. */
  outputDir?: string;
  /** The daemon can put a file on the system clipboard (macOS). */
  canCopyFile?: boolean;
}

export type PlanState = "running" | "paused" | "finishing" | "done" | "stuck";

export interface Plan {
  state: PlanState;
  wakeups: number;
  startedAt: string;
  finishedAt?: string | null;
  originalCount: number;
  awaiting?: "event" | "final" | null;
  reason?: string | null;
}

export interface QuestionOption {
  label: string;
  description?: string;
  recommended: boolean;
  /** Mockup this option stands for (file name in outputs/mockups). */
  mockup?: string;
}

export interface Question {
  question: string;
  /** Background, folded under the question as "Details" (markdown). Older forms have none. */
  context?: string;
  /** Photos the question is about, shown as thumbnails under it: board links `/api/attachments/<name>`. None: no photos. */
  images?: string[];
  options: QuestionOption[];
  multiSelect: boolean;
}

/** A change a run wanted to make outside its ticket and left alone (contracts: ticket.schema.json ideas). */
export interface Idea {
  id: string;
  /** When its run ended (the chat places the run's ideas there). */
  at: string;
  title: string;
  why: string;
}

export interface IdeaCard {
  /** doing: the user asked this ticket's Claude to check it and do it here, in a chat message. */
  state: "ticket" | "dismissed" | "doing";
  at: string;
  /** The Backlog ticket made from it. */
  ticketId?: string;
}

/** An offer to save the user's steps as a snippet (contracts: ticket.schema.json snippetOffer). */
export interface SnippetOffer {
  state: "open" | "saved" | "dismissed";
  name: string;
  text: string;
  earlierId: string;
  earlierTitle: string;
  earlierAt: string | null;
  madeAt: string;
  /** When the run that made it ended done; the card shows from then on. */
  at?: string;
  snippetId?: string;
  answeredAt?: string;
}

/** A message an AI has ready to send for the user (offer_message; contracts: ticket.schema.json sendCard). */
export interface SendCard {
  id: string;
  /**
   * waiting (for the user), counting (Send pressed, Undo until goAt), approved (the AI has its yes), sent, failed,
   * dismissed (Not now), withdrawn (by the AI).
   */
  state: "waiting" | "counting" | "approved" | "sent" | "failed" | "dismissed" | "withdrawn";
  /** Goes up with every change of what would be sent; an answer names the version it saw. */
  version: number;
  at: string;
  to: string;
  where: string;
  /** Where exactly, such as the Slack channel and thread. */
  place?: string;
  /** What it is about, one line. */
  about?: string;
  /** The conversation it goes to. */
  link?: string;
  text: string;
  files?: string[];
  kind?: "status" | "message";
  slack?: { channel: string; thread?: string };
  /** The hidden task that offered it. */
  from?: string;
  goAt?: string;
  given?: string;
  /** The AI's run ended without saying whether the message went out. */
  unsure?: boolean;
  via?: "ticket" | "phone" | "alert" | "always";
  /** This Send also made the thread always OK. */
  alwaysAdded?: boolean;
  error?: string;
  /** A Slack message with another text was held back, since the approved one had not gone out yet. */
  stopped?: string;
  sentAt?: string;
  sentLink?: string;
  /** What stands in the chat, only when it isn't the approved text. */
  sentText?: string;
}

/** One message that went out (sent-messages.jsonl). */
export interface SentMessage {
  id: string;
  at: string;
  board: string;
  ticketId: string;
  title: string;
  to: string;
  where: string;
  place?: string;
  text: string;
  link?: string;
  via?: "ticket" | "phone" | "alert" | "always" | "none";
  files?: string[];
  edited?: boolean;
  approvedText?: string;
}

/** What goes out without asking: status replies in one Slack thread. */
export interface AlwaysOk {
  id: string;
  kind: "status";
  where: string;
  to: string;
  place?: string;
  at: string;
  used: number;
  lastAt?: string;
}

/** One thing the user can try that behaves differently since a run (contracts: ticket.schema.json tryIt). */
export interface TryIt {
  at: string;
  /** Empty: the run changed files but named nothing to try, a warning that it may not have done the task. */
  text: string;
}

/** A rough version's shape, shown for the user's look (contracts: ticket.schema.json shape). */
export interface ShapeCheck {
  at: string;
  /** How the data is laid out and what to look at, from the run. */
  note: string;
  /** Image names in the ticket's outputs folder. */
  screenshots: string[];
  /** The files the change touches; `lines` null for a binary file or a folder without version history. */
  files: { path: string; lines: number | null }[];
  /** Files left out of `files` (more than 100). */
  moreFiles?: number;
}

export interface DoneCheck {
  at: string;
  startedAt?: string;
  state: "running" | "passed" | "failed" | "gaveUp" | "stopped" | "skipped" | "retry" | "overridden";
  command: string;
  try?: number;
  exitCode?: number | null;
  timedOut?: boolean;
  output?: string;
  durationMs?: number;
  /** Claude's last note, on a check that came back to the user. */
  note?: string;
}

export interface Comment {
  id: string;
  author: "user" | "ai";
  text: string;
  at: string;
}

export interface ActivityEntry {
  run: number;
  at: string;
  event: any;
}

/** What a main ticket's card shows of its family (src/board/main-ticket.ts familyCard). */
export interface FamilyCardInfo {
  tools: number;
  /** Tool tickets not finished yet (not in Done, or still running). */
  open?: number;
  /** Finished tool tickets, groups included. */
  toolsDone?: number;
  /** Its tasks and the finished ones, counted like the Tasks tab badge (a group isn't a task): "7 of 16 tasks". */
  tasks?: number;
  tasksDone?: number;
  /** Tool tickets working or queued now. */
  running: string[];
  /** Every family ticket working or queued now (tool tickets and tickets the user added). */
  working?: string[];
  costUsd: number;
  /** The feature's plan % (the main ticket and every ticket below it); null until worked out. */
  plan?: PlanUsed | null;
  line: { text: string; tone: "work" | "warn" | "fail"; until?: string | null } | null;
  waiting: { id: string; label: string; attention: string; since: string } | null;
  /** "With you" steps waiting for the user's answer in this chat, oldest first. */
  needsYou?: { id: string; label: string; attention: string; since: string }[];
  /** The times of the tasks running now; missing: none runs, or one of them has no time. */
  finish?: { id: string; from: string; by: string; late: string; guess: string; after?: string }[];
  /** When all its tasks are usually done; missing: fewer than 2 tasks at work, or too few past features to guess from. */
  finishAll?: { from: string; by: string; late: string; guess: string };
  /** Its sub-features (main tickets linked under it), oldest first; working: it or anything under it works. Missing from an older server. */
  subFeatures?: { id: string; title: string; working: boolean }[];
  /** How many sub-features are working now: "· 1 sub-feature running". Counted once each in working. */
  subFeaturesRunning?: number;
}

/** A proposed title and description from propose_ticket; partOf: move it in its family on Apply (null: out of it). */
export interface Proposal {
  title: string;
  description: string;
  partOf?: string | null;
  /** A small job: starting the work makes this main ticket do it itself as one session. */
  oneSession?: true;
  /** Who does the work when it becomes a step: a teammate's name or an AI's id. */
  teammate?: string;
}

/** A line comment sent from the Changes tab (`Ticket.review`). */
export interface SentComment {
  id: string;
  path: string;
  line: number;
  /** The code on that line when the comment was written. */
  code: string;
  text: string;
  state: "sent" | "fixed" | "open";
  note?: string;
}

/** One chat the ticket left behind. handoff: it was handed to another AI (POST /handoff or a PATCH of provider). */
export interface EarlierSession {
  sessionId: string;
  endedAt?: string;
  provider?: ProviderId;
  handoff?: HandoffRecord & { summaryFile: string } | null;
}

/** One AI in GET /handoff: ready = installed and signed in; atLimit with its resetAt (ISO or null); current = the ticket's. */
export interface HandoffAi { id: ProviderId; name: string; ready: boolean; why: string | null; atLimit: boolean; resetAt: string | null; current: boolean }

/** GET /handoff: who could carry on this ticket. uses.chrome: why it needs Claude in Chrome, or null. */
export interface HandoffInfo {
  provider: ProviderId; chat: ProviderId | null; running: boolean; paused: boolean;
  uses: { chrome: string | null; connections: boolean };
  ais: HandoffAi[];
}

interface HandoffRecord {
  from: ProviderId; to: ProviderId; at: string; reason: "limit" | "choice";
  /** Absent for default AI seats and older handoffs. */
  fromTeammate?: string;
  toTeammate?: string;
}

/** What a hand-off did (POST /handoff, and the conversation's handoff entry). earlier: its index in earlierSessions. */
export interface Handoff extends HandoffRecord {
  summaryFile?: string; summary: string; earlier: number;
  /** The old chat's entry count (conversation entry only); null when it can't be read. */
  messages?: number | null;
}

/** A run waiting for the user to sign in to a site in a board browser (`browser_ask_sign_in`). */
export interface SignInPause {
  /** The board browser's id and name. */
  browser: string;
  browserName: string;
  /** The sign-in page's site ("notion.so") and how it reads ("WhatsApp"); null when unknown. */
  site: string | null;
  siteName: string;
  /** The sign-in page Sign in opens; null when unknown. */
  url: string | null;
  since: string;
  /** When the run stops waiting (30 minutes after since). */
  endsAt: string;
  /** It asked before, went on, and still sees the sign-in page. */
  again?: boolean;
  /** The sign-in window: queued behind the tasks in `busyWith` (titles), open at `windowSite`, or closing. */
  window?: "queued" | "open" | "closing" | null;
  windowSite?: string | null;
  busyWith?: string[];
}
