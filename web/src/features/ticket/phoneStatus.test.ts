// The phone ticket header's one status button (web/src/features/ticket/phoneStatus.ts): its label and colour.
import { expect, test } from "bun:test";
import { headerShowsTurn, phoneStatus, phoneStatusRow, tasksUnderWay, turnStep } from "./phoneStatus";

const t = (o: Record<string, unknown> = {}) => ({ status: "backlog" as const, outcome: null, ...o }) as Parameters<typeof phoneStatus>[0];

test("no outcome: the column name in grey", () => {
  expect(phoneStatus(t(), null, null)).toEqual({ label: "Backlog", tone: "neutral" });
  expect(phoneStatus(t({ status: "ready" }), null, null)).toEqual({ label: "Queued", tone: "warn" });
  expect(phoneStatus(t({ status: "done", outcome: "failed" }), null, null)).toEqual({ label: "Done", tone: "neutral" });
});

test("the reason Claude needs you wins over the outcome", () => {
  expect(phoneStatus(t({ status: "review", outcome: "done" }), null, { kind: "review", label: "Ready for review" })).toEqual({ label: "Ready for review", tone: "ok" });
  expect(phoneStatus(t({ outcome: "needs_input" }), null, { kind: "questions", label: "Answer 2 questions" })).toEqual({ label: "Answer 2 questions", tone: "warn" });
  expect(phoneStatus(t({ outcome: "blocked" }), null, { kind: "blocked", label: "Blocked" }).tone).toBe("err");
  expect(phoneStatus(t({ outcome: "limit" }), null, { kind: "limit", label: "Limit hit · resets 14:00" }).label).toBe("Limit hit");
  // Old account picks have no effect.
  expect(phoneStatus(t({ outcome: "limit", claudeAccount: { name: "A", chrome: true }, limit: { chrome: true } }), null, { kind: "limit", label: "" }).label).toBe("Limit hit");
  expect(phoneStatus(t({ outcome: "limit", claudeAccount: { name: "B", chrome: false }, limit: { chrome: false } }), null, null).label).toBe("Limit hit");
});

test("resting at a usage limit says Resting with the time, as its card does; where he must pick it stays Limit hit", () => {
  const till = new Date(2026, 11, 25, 16, 0).toISOString();
  const now = new Date(2026, 11, 25, 15, 0).getTime();
  const rest = { status: "review", outcome: "limit", limit: { auto: true, resetAt: till } };
  expect(phoneStatus(t({ ...rest, desk: { state: "rest", restsTill: till } }), null, null, 0, now)).toEqual({ label: "Resting · till 16:00", tone: "neutral" });
  expect(phoneStatus(t({ ...rest, limit: { auto: true }, desk: { state: "rest" } }), null, null, 0, now).label).toBe("Resting");
  expect(phoneStatus(t({ ...rest, status: "planning", desk: { state: "rest", restsTill: till } }), null, null, 0, now).label).toBe("Resting · till 16:00");
  expect(phoneStatus(t({ ...rest, limit: { auto: false, resetAt: till }, desk: { state: "pick", restsTill: till } }), null, null, 0, now).label).toBe("Limit hit");
  // Going on again, or finished: not resting any more.
  expect(phoneStatus(t({ ...rest, running: true, desk: { state: "working" } }), null, null, 0, now).label).toBe("Replying");
  expect(phoneStatus(t({ ...rest, status: "done", desk: { state: "rest", restsTill: till } }), null, null, 0, now).label).toBe("Done");
});

test("outcomes and runs", () => {
  expect(phoneStatus(t({ status: "review", outcome: "done" }), null, null)).toEqual({ label: "Ready for review", tone: "ok" });
  expect(phoneStatus(t({ outcome: "blocked" }), null, null)).toEqual({ label: "Blocked", tone: "warn" });
  expect(phoneStatus(t({ outcome: "failed" }), null, null)).toEqual({ label: "Failed", tone: "err" });
  expect(phoneStatus(t({ status: "in_progress" }), null, null)).toEqual({ label: "Running", tone: "info", busy: true, own: true });
  expect(phoneStatus(t({ status: "in_progress", slotWait: { at: "x" } }), null, null)).toEqual({ label: "Queued", tone: "warn" });
  expect(phoneStatus(t({ status: "planning", running: true }), null, null)).toEqual({ label: "Replying", tone: "info", busy: true, own: true });
  expect(phoneStatus(t({ status: "review", outcome: "done", huddleBusy: true }), null, null)).toEqual({ label: "Huddle working", tone: "info", busy: true });
});

test("the just-finished mark shows first", () => {
  expect(phoneStatus(t({ outcome: "failed" }), { icon: "✕", tone: "failed", label: "Failed" }, { kind: "failed", label: "Run failed" }))
    .toEqual({ label: "Failed", tone: "err", icon: "✕" });
});

test("a main ticket whose tasks still run says Working on tasks, not Ready for review", () => {
  const t = { status: "review" as const, outcome: "done", main: true, familyWorking: 2 };
  expect(phoneStatus(t, null, { kind: "review", label: "Ready for review" })).toEqual({ label: "Working on tasks", tone: "info", busy: true });
  expect(phoneStatus(t, null, { kind: "questions", label: "Answer 2 questions" }).label).toBe("Answer 2 questions");
  expect(phoneStatus({ ...t, familyWorking: 0 }, null, null).label).toBe("Ready for review");
});

// The phone Chat tab's turn bar (turnStep): the next step without a switch to the Ticket tab.
const ts = (o: Partial<Parameters<typeof turnStep>[0]> = {}) => turnStep({ status: "backlog", working: false, att: null, goalLabel: null,
  reason: "", finished: false, isTask: false, taskWaits: false, proposalPending: false, ...o });

test("turn bar: Your turn wins, nothing while Claude works", () => {
  expect(ts({ att: { kind: "questions", label: "Answer 2 questions" }, goalLabel: "Answer", reason: "answer 2 questions" }))
    .toEqual({ kind: "goal", text: "answer 2 questions", label: "Answer", tone: "warn" });
  expect(ts({ working: true })).toBeNull();
});

test("turn bar: Start work in Backlog and Planning", () => {
  expect(ts()).toEqual({ kind: "start", text: "ready when you are", label: "Start work", tone: "accent" });
  expect(ts({ status: "planning" })?.label).toBe("Start work");
  expect(ts({ isTask: true })?.label).toBe("Start this task");
  expect(ts({ taskWaits: true })).toBeNull();
  expect(ts({ status: "planning", proposalPending: true })).toBeNull();
  // The newest proposal card shows its own Start work ("Ticket updated" or "Update ticket"): one Start on screen.
  expect(ts({ cardOffersStart: true })).toBeNull();
  expect(ts({ status: "planning", cardOffersStart: true })).toBeNull();
  expect(ts({ status: "ready" })).toBeNull();
});

test("turn bar: Mark done in Review and when the plan is finished", () => {
  expect(ts({ status: "review" })).toEqual({ kind: "done", text: "review the result", label: "Mark done", tone: "ok" });
  expect(ts({ status: "review", finished: true })?.label).toBe("Mark done");
  expect(ts({ status: "done" })).toBeNull();
});

test("turn bar: no Start work for a main ticket whose tasks already run", () => {
  expect(ts({ status: "planning", tasksRun: true })).toBeNull();
  expect(ts({ status: "backlog", tasksRun: true })).toBeNull();
  expect(ts({ status: "planning", tasksRun: false })?.label).toBe("Start work");
  // Your turn still shows its own button.
  expect(ts({ status: "planning", tasksRun: true, att: { kind: "questions", label: "Answer 2 questions" }, goalLabel: "Answer", reason: "answer 2 questions" })?.kind).toBe("goal");
});

test("turn bar: no Start work while the ticket comes back by itself; a question still leads", () => {
  expect(ts({ status: "planning", comesBack: true })).toBeNull();
  expect(ts({ status: "review", comesBack: true })?.label).toBe("Mark done");
  expect(ts({ status: "planning", comesBack: true, att: { kind: "reply", label: "Asked you" }, goalLabel: "Answer", reason: "asked you" })?.kind).toBe("goal");
  expect(ts({ status: "planning", comesBack: true, att: { kind: "reply", label: "Plan ready" }, reason: "plan ready" })?.kind).toBe("start");
});

test("tasksUnderWay: a task running or queued, or a running plan with open tasks", () => {
  const card = (running: string[], open = 0) => ({ running, open });
  expect(tasksUnderWay({ main: true, familyCard: card(["t_1"]) })).toBe(true);
  expect(tasksUnderWay({ main: true, plan: { state: "running" }, familyCard: card([], 3) })).toBe(true);
  expect(tasksUnderWay({ main: true, plan: { state: "running" }, familyCard: card([], 0) })).toBe(false);
  expect(tasksUnderWay({ main: true, plan: { state: "paused" }, familyCard: card([], 3) })).toBe(false);
  expect(tasksUnderWay({ main: true, plan: null, familyCard: null })).toBe(false);
  // Not a main ticket: never.
  expect(tasksUnderWay({ main: false, familyCard: card(["t_1"]) })).toBe(false);
});

test("the header drops \"· Your turn\" and its reason only while the chat's turn bar is on screen", () => {
  expect(headerShowsTurn({ phone: true, tab: "chat", turnBarShown: true })).toBe(false);
  // The amber bar replaced it, or no bar: the reason stays.
  expect(headerShowsTurn({ phone: true, tab: "chat", turnBarShown: false })).toBe(true);
  // Other tabs keep "limit hit, resets 14:00" or "run failed".
  expect(headerShowsTurn({ phone: true, tab: "changes", turnBarShown: true })).toBe(true);
  expect(headerShowsTurn({ phone: true, tab: "family", turnBarShown: false })).toBe(true);
  // Desktop has no turn bar and no phone header.
  expect(headerShowsTurn({ phone: false, tab: "chat", turnBarShown: true })).toBe(true);
});

test("a saved pause takes precedence over the Review column until work resumes", () => {
  const review = { kind: "review", label: "Ready for review" };
  const paused = t({ status: "review", outcome: "stopped", running: false });
  expect(phoneStatus(paused, null, review)).toEqual({ label: "Paused", tone: "neutral" });
  expect(phoneStatus({ ...paused, running: true }, null, null).label).toBe("Replying");
  expect(phoneStatus({ ...paused, status: "done" }, null, null).label).toBe("Done");
  expect(phoneStatus({ ...paused, outcome: "done" }, null, review).label).toBe("Ready for review");
});

test("the phone header drops its status row while the ticket's own run replies, and keeps it otherwise", () => {
  const replying = phoneStatus(t({ status: "planning", running: true }), null, null);
  expect(replying.label).toBe("Replying");
  expect(phoneStatusRow(replying, false)).toBe(false);
  // An open question's "Your turn" link still shows.
  expect(phoneStatusRow(replying, true)).toBe(true);
  // A run with a finish time shows its status and that time.
  expect(phoneStatusRow(phoneStatus(t({ status: "in_progress" }), null, null), false)).toBe(false);
  expect(phoneStatusRow(phoneStatus(t({ status: "in_progress" }), null, null), false, true)).toBe(true);
  expect(phoneStatusRow(phoneStatus(t({ ticketPaused: true, desk: { state: "paused" } }), null, null), false)).toBe(true);
  expect(phoneStatusRow(phoneStatus(t({ status: "ready" }), null, null), false)).toBe(true);
  expect(phoneStatusRow(phoneStatus(t({ huddleBusy: true }), null, null), false)).toBe(true);
  expect(phoneStatusRow(phoneStatus(t(), null, null, 2), false)).toBe(true);
  expect(phoneStatusRow(phoneStatus(t({ running: true }), { label: "Done", tone: "ok", icon: "✓" } as never, null), false)).toBe(true);
});

const snoozed = (kind: string, until = "9999-12-31T23:59:59.000Z") => ({ snoozed: { attention: { kind, label: "l", since: "x" }, until } });
test("a snoozed ticket says so and until when, whatever its status; one that works says that", () => {
  const in5h = new Date(Date.now() + 5 * 3600_000 + 60_000).toISOString();
  expect(phoneStatus(t({ status: "review", outcome: "needs_input", ...snoozed("questions", in5h) }), null, null)).toEqual({ label: "Snoozed · back in 5h", tone: "neutral" });
  expect(phoneStatus(t({ status: "in_progress", main: true, ...snoozed("blocked") }), null, null)).toEqual({ label: "Snoozed · until you unsnooze", tone: "neutral" });
  expect(phoneStatus(t({ status: "planning", running: true, ...snoozed("reply") }), null, null).label).toBe("Replying");
  // Both: Tracking's own word.
  expect(phoneStatus(t({ status: "review", tracking: { on: true }, ...snoozed("review") }), null, null).label).toBe("Tracking");
});

test("turn bar: a snoozed question offers no Mark done or Start work; snoozed finished work keeps Mark done", () => {
  expect(ts({ status: "review", snoozed: "questions" })).toBeNull();
  expect(ts({ status: "planning", snoozed: "proposal" })).toBeNull();
  expect(ts({ status: "review", snoozed: "review" })?.label).toBe("Mark done");
});
