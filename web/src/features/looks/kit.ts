// The look kit (version KIT_VERSION): the messages between the board page and a look (contracts/looks.md is the written
// contract; this file is the code that keeps it). Pure: no DOM, no React, so it is tested on its own (kit.test.ts).
//
// The kit only grows. A field is added, never removed, renamed or given another meaning; a look ignores fields it
// doesn't know. KIT_VERSION goes up when something is added, and contracts/looks.md gets a line under "What's new".
//
// Every list in a message is capped (LIMITS): real boards have thousands of tickets. The snapshot is built only from
// what it is given: the board's loaded tickets, the Inbox and Done's first page (useNewestDone.ts asks for that one).
import { BOARD_COLUMNS, familyBusy, groupByColumn, waitsForSlot, type Status } from "../board/columns";
import { featureRows, featureTasks, familyState, onBoard, settled, type FamilyState, type FeatureTicket } from "../family/family";
import { liveLine, runMood } from "../avatar/avatarMood";
import type { AvatarMood } from "../avatar/avatarLook";
import { isFeatureCard, type ShipTicket } from "../ship/shipEvents";
import type { InboxItem } from "../../lib/api/types/helper";

/**
 * The ticket fields the kit reads (a board Ticket has them all). Written out here, not imported from lib/api, so the
 * kit and its test stay free of the page's request code (the root type check has no DOM).
 */
export type KitTicket = FeatureTicket & Parameters<typeof onBoard>[0] & {
  title: string; status: Status; order: number; pinnedAt?: string | null; slotWait?: { at: string } | null;
  running?: boolean; familyWorking?: number; stepsRunning?: number;
  provider?: string | null; conversationProvider?: string | null; claudeAccount?: { name: string } | null;
  lastActivity?: string | null; lastActivityAt?: string | null; runNote?: string | null; runStartedAt?: string | null;
  attention?: unknown; runPlan?: { items: { text: string; state: "todo" | "doing" | "done" | "dropped" }[] } | null;
  familyCard?: { tools: number; tasks?: number; needsYou?: unknown[] } | null;
};
type Ticket = KitTicket;

/** The kit version this board speaks. A look whose manifest asks for more shows a note instead of loading. */
export const KIT_VERSION = 5;

/** The caps on every list the kit sends (also sent in each snapshot as `limits`, so a look can say "and 4 more"). */
export const LIMITS = {
  /** Features in progress. */
  features: 12,
  /** Tasks per feature: open ones first, then the most recently finished. */
  tasks: 12,
  /** Steps of a feature's plan. */
  plan: 20,
  /** Tickets that need the user, and tickets in Review. */
  items: 10,
  /** Kit 4: single tickets (not features, not tasks) per column: Planning, Queued and In progress each. */
  solo: 12,
  /** The last few done (kit 5: 10, was 5). */
  recent: 10,
  /** Kit 5: Done tickets in one `paged` answer (built-in looks only). */
  page: 10,
  /** Events in one message burst (a board that reloads may see many changes at once). */
  events: 20,
  /** Characters of any text field (titles, lines). */
  text: 200,
} as const;

/** The board columns a look sees (Queued tickets count in In progress, as on the board). */
export type KitColumnId = Exclude<Status, "ready">;
/** The teammate a task is: its kind (Builder builds, Fixer fixes...). "task" for any other kind. */
export type KitRole = "build" | "fix" | "test" | "explore" | "review" | "task";
export const ROLE_NAMES: Record<KitRole, string> = { build: "Builder", fix: "Fixer", test: "Tester", explore: "Explorer", review: "Reviewer", task: "Task" };
export type KitEventName = "shipped" | "landed" | "question" | "run-started" | "run-ended";

export interface KitTask {
  id: string;
  title: string;
  role: KitRole;
  roleName: string;
  /** Which AI works it: "claude", "codex", "gemini", "grok". */
  ai: string;
  /** With several Claude accounts, the account its last run used ("A", "B"); null otherwise. */
  account: string | null;
  /** Its state in the feature (family.ts FamilyState: working, waiting, done, passed, problem, failed, needs_you, in_review, paused). */
  state: FamilyState;
  /** The face to show: idle, thinking, working, waiting, done, failed. */
  mood: AvatarMood;
  /** What it does right now (its live line or Claude's note), or null when it isn't running. */
  doing: string | null;
  needsYou: boolean;
  /** When its current run started (running only). */
  startedAt: string | null;
}

export interface KitFeature {
  id: string;
  title: string;
  column: KitColumnId;
  /** The plan step it is on now (the step marked doing), or null. */
  step: string | null;
  /** Claude's short note on the feature's card, or null. */
  note: string | null;
  plan: { text: string; state: "todo" | "doing" | "done" | "dropped" }[];
  planMore: number;
  working: boolean;
  needsYou: boolean;
  tasksDone: number;
  tasksTotal: number;
  tasks: KitTask[];
  tasksMore: number;
  /** Kit 2: the lead's own run, like a task's: its Claude account ("A", "B" or null), its face and what it does now. */
  account: string | null;
  mood: AvatarMood;
  doing: string | null;
}

export interface KitItem { id: string; title: string }

/** Kit 4: a single ticket (not a feature, not a task inside one) that the board shows in Planning, Queued or In
 *  progress: one Claude on it, no tasks. */
export interface KitSolo {
  id: string;
  title: string;
  /** Where its card is: "planning", "queued" (waiting to start) or "in_progress". */
  place: "planning" | "queued" | "in_progress";
  /** working: a run is on it now; needs_you: it waits on the user; waiting: neither (queued, or planning between runs). */
  state: "working" | "waiting" | "needs_you";
  /** The face to show: idle, thinking, working, waiting, done, failed. */
  mood: AvatarMood;
  /** What it does right now (its live line or Claude's note), or null when it isn't running. */
  doing: string | null;
  needsYou: boolean;
  /** With several Claude accounts, the account its last run used ("A", "B"); null otherwise. */
  account: string | null;
}

/** Board to look: what the board shows now. Sent after "ready" and again whenever it changes. */
export interface KitBoard {
  type: "board";
  kit: number;
  sentAt: string;
  board: { name: string };
  theme: KitTheme;
  columns: { id: KitColumnId; name: string; count: number }[];
  /** Tickets running now (working or answering). */
  running: number;
  features: KitFeature[];
  featuresMore: number;
  needsYou: { count: number; items: (KitItem & { why: string })[] };
  review: { count: number; items: KitItem[] };
  /** Kit 2: the Backlog column, in board order. */
  backlog: { count: number; items: KitItem[] };
  done: { count: number; recent: (KitItem & { feature: boolean })[] };
  /** Kit 4: single tickets in Planning, Queued and In progress: In progress first, then Queued, then Planning, each
   *  column in the board's own order (pins first) and capped at `limits.solo`; `counts` has every one per column. */
  solo: { count: number; counts: { planning: number; queued: number; in_progress: number }; items: KitSolo[] };
  limits: typeof LIMITS;
}

export interface KitTheme {
  mode: "light" | "dark";
  /** The board's colour tokens by name without the leading dashes ("bg", "surface", "agent-build"...). */
  colors: Record<string, string>;
  font: string;
}

/** The board's colour tokens a look gets (styles.css :root). Capped by being a fixed list. */
export const THEME_TOKENS = [
  "bg", "surface", "surface-2", "border", "border-strong", "text", "muted",
  "accent", "accent-strong", "accent-text", "on-accent", "accent-soft",
  "ok", "ok-soft", "warn", "warn-soft", "err", "err-soft", "info", "info-soft",
  "st-running", "st-review", "st-planning", "st-done",
  "agent-build", "agent-fix", "agent-test", "agent-explore", "agent-review",
] as const;

/** Board to look: one moment ("shipped", "landed", "question", "run-started", "run-ended"). */
export interface KitEvent {
  type: "event";
  kit: number;
  event: KitEventName;
  id: string;
  title: string;
  at: string;
}

/** One mood's pictures of Claude's animal: the flat drawing (an SVG data URL, always there) and the baked 3D loop
 *  (a PNG data URL of `frames` pictures side by side, played in `ms`; null while it is made or where 3D can't run). */
export interface KitPicture {
  flat: string;
  strip: { src: string; frames: number; ms: number; loop: boolean; still: number } | null;
}

/** Board to look: Claude's animal in every mood, and each role's name and colour. Sent after "ready", and again as
 *  baked loops arrive. */
export interface KitPictures {
  type: "pictures";
  kit: number;
  claude: { name: string; animal: string; tile: string; tileColors: { a: string; b: string } };
  moods: Record<AvatarMood, KitPicture>;
  /** `icon` (kit 2): the board's role icon as a whole `<svg>` (24x24 view, stroked in `currentColor`), to put inline. */
  roles: Record<KitRole, { name: string; color: string; icon: string }>;
}

/** Kit 3: the columns a look may move a ticket to (`ready` is the board's Queued column: Claude starts it right away). */
export const MOVE_TARGETS = ["backlog", "planning", "ready"] as const;
export type KitMoveTarget = typeof MOVE_TARGETS[number];

/** Kit 4, board to look: the answer to every `move` a look asks for. ok: the board moved it (its next snapshot shows
 *  it there); otherwise `why` says in a short line why not, and the look puts the note back. `id` echoes the look's
 *  own id when it is id-shaped (null otherwise), whether or not the board holds it; `to` null when it isn't a move target. */
export interface KitMoved {
  type: "moved";
  kit: number;
  id: string | null;
  to: KitMoveTarget | null;
  ok: boolean;
  why: string | null;
}

export const movedAnswer = (id: string | null, to: unknown, why: string | null): KitMoved => ({
  type: "moved", kit: KIT_VERSION, id, to: (MOVE_TARGETS as readonly unknown[]).includes(to) ? to as KitMoveTarget : null, ok: why === null, why: why === null ? null : cut(why),
});

/** Whether a look's message is a move request at all (readRequest may still turn it down). */
export const isMoveAsk = (data: unknown): boolean => !!data && typeof data === "object" && (data as { type?: unknown }).type === "move";

/** Look to board: the only things a look may say. Anything else is ignored. */
export type LookRequest =
  | { type: "ready" }
  | { type: "open"; what: "ticket" | "chat"; id: string }
  | { type: "open"; what: "inbox" }
  /** Kit 3: open the board's New ticket window (the user types it; nothing is made without them). */
  | { type: "new" }
  /** Kit 3, built-in looks only for now: move a Backlog ticket, as a drag on the board would. `before`: in Backlog,
   *  the ticket it lands above (null: the end); ignored for the other targets, where it joins the end. */
  | { type: "move"; id: string; to: KitMoveTarget; before: string | null }
  /** Kit 5, built-in looks only: a page of this board's Done column, `page` 1 the newest (LIMITS.page a page, the
   *  same cards and order as the board's Done column). The board answers with `paged`. */
  | { type: "page"; what: "done"; page: number };
// Kit 4: a look also says { type: "drag" } when a drag starts. Only the host frame reads it (frame.ts: a long mouse
// drag still counts); it never reaches the board.

const cut = (s: string | null | undefined): string => (s ?? "").slice(0, LIMITS.text);

/** Kit 5: the highest Done page a look may ask for (a page past the end comes back empty). */
export const MAX_PAGE = 10_000;
/** Kit 5: the most ids from `paged` answers the board keeps as openable (the newest pages' ids; older ones drop). */
export const PAGED_IDS = 50;

/** Kit 5, board to look: the answer to every `page` a look asks for. ok: `items` is that page of Done (newest first),
 *  `total` the Done column's size and `more` whether older pages follow; otherwise `why` says in a short line why not
 *  (another page is still on its way, the look isn't built in, the board couldn't get it), with no items. */
export interface KitPaged {
  type: "paged";
  kit: number;
  what: "done";
  /** The page asked for, when it was a whole number from 1 to MAX_PAGE; null otherwise. */
  page: number | null;
  ok: boolean;
  why: string | null;
  items: (KitItem & { feature: boolean })[];
  total: number;
  more: boolean;
}

/** Whether a look's message asks for a page at all (readRequest may still turn it down). */
export const isPageAsk = (data: unknown): boolean => !!data && typeof data === "object" && (data as { type?: unknown }).type === "page";

/** The page number a look asked for, when it is a whole number from 1 to MAX_PAGE. */
export const pageOf = (data: unknown): number | null => {
  const n = (data as { page?: unknown } | null)?.page;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= MAX_PAGE ? n : null;
};

/** Where page n starts in the Done column. */
export const pageOffset = (page: number): number => (page - 1) * LIMITS.page;

/** A page the board can't give (why), or a page of Done tickets in the column's order as the server sent them. */
export const pagedRefused = (page: number | null, why: string): KitPaged =>
  ({ type: "paged", kit: KIT_VERSION, what: "done", page, ok: false, why: cut(why), items: [], total: 0, more: false });

export function pagedAnswer(page: number, tickets: (ShipTicket & { title: string })[], total: number): KitPaged {
  const items = tickets.slice(0, LIMITS.page).map((t) => ({ id: t.id, title: cut(t.title), feature: isFeatureCard(t) }));
  const all = Math.max(0, total);
  return { type: "paged", kit: KIT_VERSION, what: "done", page, ok: true, why: null, items, total: all, more: pageOffset(page) + items.length < all };
}
const cutOrNull = (s: string | null | undefined): string | null => (s ? cut(s) : null);

/** The column a ticket's card shows in (queued and folder-waiting tickets in In progress, a busy feature too). */
export function kitColumn(t: Ticket): KitColumnId {
  if (waitsForSlot(t) || familyBusy(t) || t.status === "ready") return "in_progress";
  return t.status;
}

const ROLES = new Set<KitRole>(["build", "fix", "test", "explore", "review"]);
export const roleOf = (kind: string | null | undefined): KitRole => (kind && ROLES.has(kind as KitRole) ? kind as KitRole : "task");

function moodOf(t: Ticket, state: FamilyState): AvatarMood {
  if (t.running) return runMood(t.lastActivity);
  if (state === "needs_you" || state === "in_review") return "waiting";
  if (state === "done" || state === "passed") return "done";
  if (state === "failed" || state === "problem") return "failed";
  if (state === "working") return "thinking";
  return "idle";
}

function kitTask(t: Ticket, needs: ReadonlySet<string>, claudeName: string): KitTask {
  const needsYou = needs.has(t.id) || !!t.attention;
  const state = familyState(t, needsYou);
  const role = roleOf(t.kind);
  return {
    id: t.id,
    title: cut(t.title),
    role,
    roleName: ROLE_NAMES[role],
    ai: t.provider ?? t.conversationProvider ?? "claude",
    account: t.claudeAccount?.name ?? null,
    state,
    mood: moodOf(t, state),
    doing: t.running ? cutOrNull(liveLine(t.lastActivity, claudeName) ?? t.runNote) : null,
    needsYou,
    startedAt: t.running ? t.runStartedAt ?? null : null,
  };
}

const newest = (t: Ticket) => t.lastActivityAt ?? t.runEndedAt ?? t.updatedAt ?? "";

/** The features in progress: open features (and finished ones a step of which runs again), busy ones first. */
function kitFeatures(tickets: Ticket[], needs: ReadonlySet<string>, claudeName: string): { list: KitFeature[]; more: number } {
  // A feature is a main ticket with tasks or a written status (isFeatureCard): every ticket the user makes is `main`.
  const open = tickets.filter((t) => isFeatureCard(t) && (t.status !== "done" || familyBusy(t)));
  const busy = (t: Ticket) => (t.running || (t.familyWorking ?? 0) > 0 ? 2 : needs.has(t.id) || t.attention ? 1 : 0);
  open.sort((a, b) => busy(b) - busy(a) || newest(b).localeCompare(newest(a)));
  const list = open.slice(0, LIMITS.features).map((top): KitFeature => {
    const rows = featureRows(tickets, top.id);
    const all = featureTasks(rows);
    const states = new Map(all.map((t) => [t.id, familyState(t, needs.has(t.id) || !!t.attention)]));
    const done = all.filter((t) => settled(states.get(t.id)!)).length;
    // Open tasks first (running ones before waiting ones), then the most recently finished.
    const order = all.slice().sort((a, b) => {
      const sa = settled(states.get(a.id)!), sb = settled(states.get(b.id)!);
      if (sa !== sb) return sa ? 1 : -1;
      if (!sa && !!a.running !== !!b.running) return a.running ? -1 : 1;
      return newest(b).localeCompare(newest(a));
    });
    const items = top.runPlan?.items ?? [];
    const plan = items.slice(0, LIMITS.plan).map((i) => ({ text: cut(i.text), state: i.state }));
    return {
      id: top.id,
      title: cut(top.title),
      column: kitColumn(top),
      step: cutOrNull(items.find((i) => i.state === "doing")?.text),
      note: cutOrNull(top.runNote),
      plan,
      planMore: Math.max(0, items.length - plan.length),
      working: !!top.running || (top.familyWorking ?? 0) > 0,
      needsYou: needs.has(top.id) || !!top.attention || !!top.familyCard?.needsYou?.length,
      tasksDone: done,
      tasksTotal: all.length,
      tasks: order.slice(0, LIMITS.tasks).map((t) => kitTask(t, needs, claudeName)),
      tasksMore: Math.max(0, order.length - LIMITS.tasks),
      account: top.claudeAccount?.name ?? null,
      mood: moodOf(top, familyState(top, needs.has(top.id) || !!top.attention)),
      doing: top.running ? cutOrNull(liveLine(top.lastActivity, claudeName) ?? top.runNote) : null,
    };
  });
  return { list, more: Math.max(0, open.length - list.length) };
}

/** The single tickets the board shows as cards in Planning, Queued and In progress. */
function kitSolo(shown: Ticket[], needs: ReadonlySet<string>, claudeName: string): KitBoard["solo"] {
  const byColumn = groupByColumn(shown);
  const items: KitSolo[] = [];
  const counts = { planning: 0, queued: 0, in_progress: 0 };
  // Column by column, in the board's own order; tasks (their feature's table has them) and features are left out.
  for (const [col, place] of [["in_progress", "in_progress"], ["ready", "queued"], ["planning", "planning"]] as const) {
    const list = (byColumn.get(col) ?? []).filter((t) => !t.tool && !t.partOf && !t.parentId && !isFeatureCard(t));
    counts[place] = list.length;
    for (const t of list.slice(0, LIMITS.solo)) {
      const needsYou = needs.has(t.id) || !!t.attention;
      items.push({
        id: t.id,
        title: cut(t.title),
        place,
        state: t.running ? "working" : needsYou ? "needs_you" : "waiting",
        // Its face: at work while a run is on it, waiting while it waits on the user, idle otherwise (queued, planning).
        mood: t.running ? runMood(t.lastActivity) : needsYou ? "waiting" : "idle",
        doing: t.running ? cutOrNull(liveLine(t.lastActivity, claudeName) ?? t.runNote) : null,
        needsYou,
        account: t.claudeAccount?.name ?? null,
      });
    }
  }
  return { count: counts.planning + counts.queued + counts.in_progress, counts, items };
}

export interface SnapshotInput {
  boardName: string;
  /** The board's loaded tickets (what the page holds: open work, its families, the loaded part of Done). */
  tickets: Ticket[];
  /** Finished tickets not loaded yet (the Done column's "N more"). */
  doneUnloaded: number;
  /** The server's first Done page (useNewestDone.ts): the true newest shipped. Null until it came: the loaded ones. */
  newestDone?: Ticket[] | null;
  /** The Inbox (every board's): only this board's items count. */
  inbox: InboxItem[];
  board: string;
  theme: KitTheme;
  claudeName: string;
  now?: Date;
}

/**
 * The newest shipped, top to bottom as the Done column shows them: the server's first Done page (`page`), with the held
 * copies, which get every live update, in place of its own. So a ticket that just shipped is on top and one that left
 * Done is gone before the next page comes. Held Done tickets below the page's last one stay out: the column may have
 * others between that the board hasn't loaded.
 */
export function newestShipped(page: Ticket[], held: Ticket[]): Ticket[] {
  const ids = new Set(page.map((t) => t.id));
  const mine = new Map(held.filter((t) => ids.has(t.id)).map((t) => [t.id, t]));
  const all = [...page.map((t) => mine.get(t.id) ?? t), ...held.filter((t) => t.status === "done" && !ids.has(t.id))];
  const column = groupByColumn(all.filter((t) => onBoard(t))).get("done") ?? [];
  // A page that isn't full is the whole column.
  const end = page.length < LIMITS.recent ? column.length : column.reduce((at, t, i) => (ids.has(t.id) ? i + 1 : at), 0);
  return column.slice(0, Math.min(end, LIMITS.recent));
}

/** The snapshot a look gets ("board" message). */
export function buildSnapshot(i: SnapshotInput): KitBoard {
  const shown = i.tickets.filter((t) => onBoard(t));
  const counts = new Map<KitColumnId, number>();
  for (const t of shown) counts.set(kitColumn(t), (counts.get(kitColumn(t)) ?? 0) + 1);
  const mine = i.inbox.filter((x) => x.profile === i.board && !x.snoozedUntil);
  const needs = new Set(mine.map((x) => x.id));
  const byPlace = (a: Ticket, b: Ticket) => a.order - b.order;
  const review = shown.filter((t) => kitColumn(t) === "review").sort(byPlace);
  const done = shown.filter((t) => kitColumn(t) === "done").sort(byPlace);
  // In the board's own order (columns.ts): pinned cards first, so a look's `move` before a note means what it shows.
  const backlog = groupByColumn(shown).get("backlog") ?? [];
  const features = kitFeatures(i.tickets, needs, i.claudeName);
  return {
    type: "board",
    kit: KIT_VERSION,
    sentAt: (i.now ?? new Date()).toISOString(),
    board: { name: cut(i.boardName) },
    theme: i.theme,
    columns: BOARD_COLUMNS.map((c) => ({
      id: c.id as KitColumnId,
      name: c.label,
      count: (counts.get(c.id as KitColumnId) ?? 0) + (c.id === "done" ? Math.max(0, i.doneUnloaded) : 0),
    })),
    running: i.tickets.filter((t) => t.running).length,
    features: features.list,
    featuresMore: features.more,
    needsYou: {
      count: mine.length,
      items: mine.slice(0, LIMITS.items).map((x) => ({ id: x.id, title: cut(x.title), why: cut(x.attention?.label) })),
    },
    review: { count: review.length, items: review.slice(0, LIMITS.items).map((t) => ({ id: t.id, title: cut(t.title) })) },
    backlog: { count: backlog.length, items: backlog.slice(0, LIMITS.items).map((t) => ({ id: t.id, title: cut(t.title) })) },
    done: {
      count: done.length + Math.max(0, i.doneUnloaded),
      recent: (i.newestDone ? newestShipped(i.newestDone, i.tickets) : done.slice(0, LIMITS.recent)).map((t) => ({ id: t.id, title: cut(t.title), feature: isFeatureCard(t) })),
    },
    solo: kitSolo(shown, needs, i.claudeName),
    limits: LIMITS,
  };
}

/** What the last snapshot's events were worked out from: which tickets ran and which needed the user. */
export interface EventMemory { running: Set<string>; needs: Set<string> }

/** The run and question events between two moments (none the first time: a look that starts sees no old news). */
export function diffEvents(prev: EventMemory | null, tickets: Ticket[], inbox: InboxItem[], board: string, now = new Date()): { events: KitEvent[]; memory: EventMemory } {
  const running = new Set(tickets.filter((t) => t.running).map((t) => t.id));
  const mine = inbox.filter((x) => x.profile === board && !x.snoozedUntil);
  const needs = new Set(mine.map((x) => x.id));
  const memory = { running, needs };
  if (!prev) return { events: [], memory };
  const at = now.toISOString();
  const title = new Map(tickets.map((t) => [t.id, t.title]));
  const ev = (event: KitEventName, id: string, t?: string): KitEvent => ({ type: "event", kit: KIT_VERSION, event, id, title: cut(t ?? title.get(id)), at });
  const events: KitEvent[] = [];
  for (const id of running) if (!prev.running.has(id)) events.push(ev("run-started", id));
  for (const id of prev.running) if (!running.has(id) && title.has(id)) events.push(ev("run-ended", id));
  for (const x of mine) if (!prev.needs.has(x.id)) events.push(ev("question", x.id, x.title));
  return { events: events.slice(0, LIMITS.events), memory };
}

/** A "shipped" or "landed" event, from the shipping moment (ship/shipEvents.ts onShip). */
export const shipEvent = (event: "shipped" | "landed", id: string, title: string, now = new Date()): KitEvent =>
  ({ type: "event", kit: KIT_VERSION, event, id, title: cut(title), at: now.toISOString() });

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * What a look asked, if it is one of the kit's requests for something that exists; null for anything else (the board
 * ignores it). `exists`: whether the board holds a ticket with that id.
 */
export function readRequest(data: unknown, exists: (id: string) => boolean): LookRequest | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if (d.type === "ready") return { type: "ready" };
  if (d.type === "new") return { type: "new" };
  if (d.type === "move") {
    const ok = (x: unknown): x is string => typeof x === "string" && ID.test(x) && exists(x);
    if (!ok(d.id) || !(MOVE_TARGETS as readonly unknown[]).includes(d.to)) return null;
    const before = d.before === undefined || d.before === null ? null : d.before;
    if (before !== null && (!ok(before) || before === d.id)) return null;
    return { type: "move", id: d.id, to: d.to as KitMoveTarget, before };
  }
  if (d.type === "page") {
    const page = pageOf(d);
    return d.what === "done" && page !== null ? { type: "page", what: "done", page } : null;
  }
  if (d.type !== "open") return null;
  if (d.what === "inbox") return { type: "open", what: "inbox" };
  if ((d.what === "ticket" || d.what === "chat") && typeof d.id === "string" && ID.test(d.id) && exists(d.id)) {
    return { type: "open", what: d.what, id: d.id };
  }
  return null;
}
