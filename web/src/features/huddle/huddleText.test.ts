import { expect, test } from "bun:test";
import { resetTitle, scopeChip, usageText } from "../team/teamText";
import {
  applyProposedTemplate, huddleIdle, IDLE_HUDDLE_MS, applyTemplate, brakeLabel, brakeHeadline, budgetRaise, budgetSentence, budgetShort, budgetText, onPlanText, huddlePlan, stepLabel, clause, closeCountdown, stoppedWhenDone, digestPreview, digestSenders, parseDigest, draftError, draftTags, idleFor, isForYou, untaggedHint, draftSize, guestTickets, handleInitials, mentionCandidates, mentionQuery, mergeMessages, participantActivity, pickHuddle, huddleRound, huddleTitle, ticketHuddles, rosterDraft, rowHandle, sortHuddles, sourceLabel, upsertHuddle, withActivity, contextText, BIG_CONTEXT_TOKENS, participantRole, clampSideWidth, SIDE_DEFAULT, handInGroups, handInStatus, waitingBoxes,
} from "./huddleText";
import { mergeSteps, modelLabel, sessionMeta, sessionState, shortSession, toolIcon } from "../chat/sessionText";

type P = { handle: string; role: string; kind: string; mode: string; status: string; statusReason?: string | null; lastActivity?: string | null; gone?: boolean; error?: string | null; };
type H = { id: string; hostTicket: string; status: string; createdAt: string; participants: P[] };

const p = (handle: string, x: Partial<P> = {}): P => ({ handle, role: handle, mode: "tagged", status: "idle", kind: "agent", ...x });
const huddle = (x: Partial<H> = {}): H => ({
  id: "h1", hostTicket: "t1", status: "live", createdAt: "2026-10-10T01:00:00Z", participants: [p("you", { kind: "human", mode: "monitor" }), p("main", { kind: "ticket-main" }), p("qa-1", { role: "QA", mode: "monitor" })], ...x,
});
const msg = (seq: number) => ({ id: `m${seq}`, seq });

test("pickHuddle: the open one hosted here, else the newest closed one", () => {
  const closedOld = huddle({ id: "a", status: "closed", createdAt: "2026-10-01T00:00:00Z" });
  const closedNew = huddle({ id: "b", status: "closed", createdAt: "2026-10-05T00:00:00Z" });
  const open = huddle({ id: "c", status: "stopped", createdAt: "2026-10-02T00:00:00Z" });
  const elsewhere = huddle({ id: "d", hostTicket: "t2" });
  expect(pickHuddle([closedOld, open, closedNew, elsewhere], "t1")?.id).toBe("c");
  expect(pickHuddle([closedOld, closedNew, elsewhere], "t1")?.id).toBe("b");
  expect(pickHuddle([elsewhere], "t1")).toBeNull();
});

test("pickHuddle by id: the picked round, the default when it isn't this ticket's; ticketHuddles and huddleRound", () => {
  const r1 = huddle({ id: "a", status: "closed", createdAt: "2026-10-01T00:00:00Z" });
  const r2 = huddle({ id: "b", status: "live", createdAt: "2026-10-05T00:00:00Z" });
  const elsewhere = huddle({ id: "d", hostTicket: "t2" });
  const all = [r2, elsewhere, r1];
  expect(pickHuddle(all, "t1", "a")?.id).toBe("a");
  expect(pickHuddle(all, "t1", null)?.id).toBe("b");
  expect(pickHuddle(all, "t1", "d")?.id).toBe("b");
  expect(pickHuddle(all, "t1", "gone")?.id).toBe("b");
  expect(ticketHuddles(all, "t1").map((h) => h.id)).toEqual(["b", "a"]);
  expect(huddleRound(all, r1)).toBe(1);
  expect(huddleRound(all, r2)).toBe(2);
});

test("huddleTitle: the brief's goal or first line, shortened; else the template; else the date", () => {
  const base = { hostTicket: "t1", status: "closed", createdAt: "2026-10-10T11:20:00Z" };
  expect(huddleTitle({ ...base, brief: { text: "## Brief\n**Goal:** Competitor study: Paperclip\nDecisions: none" } })).toBe("Competitor study: Paperclip");
  expect(huddleTitle({ ...base, brief: { text: "\n# What to improve next\nmore" } })).toBe("What to improve next");
  expect(huddleTitle({ ...base, brief: { text: "x".repeat(80) } })).toBe(`X${"x".repeat(46)}…`);
  expect(huddleTitle({ ...base, brief: null, template: "design-review" })).toBe("design-review");
  expect(huddleTitle({ ...base })).toContain("2026");
});

test("mergeMessages: by seq, no duplicates", () => {
  expect(mergeMessages([msg(1), msg(3)], [msg(3), msg(2), msg(4)]).map((m) => m.seq)).toEqual([1, 2, 3, 4]);
});

test("@ autocomplete: the partial before the caret, @main first, never @you", () => {
  expect(mentionQuery("hi @ma", 6)).toEqual({ start: 3, query: "ma" });
  expect(mentionQuery("@", 1)).toEqual({ start: 0, query: "" });
  expect(mentionQuery("mail a@b", 8)).toBeNull();
  expect(mentionQuery("@main done", 10)).toBeNull();
  expect(mentionCandidates(huddle()).map((c) => c.handle)).toEqual(["main", "all", "qa-1"]);
});

test("participant activity and initials", () => {
  expect(participantActivity(p("r", { status: "working", lastActivity: "Reading export.ts" }))).toBe("Reading export.ts");
  expect(participantActivity(p("r", { mode: "monitor" }))).toBe("watching");
  expect(participantActivity(p("r"))).toBe("idle");
  expect(participantActivity(p("r", { mode: "monitor" }), true)).toBe("idle");
  expect(participantActivity(p("r", { status: "failed", error: "boom\nmore" }))).toBe("failed: boom");
  expect(participantActivity(p("r", { status: "blocked", statusReason: "need the spec" }))).toBe("blocked: need the spec");
  expect(participantActivity(p("r", { status: "done" }))).toBe("done");
  expect(handleInitials("qa-2")).toBe("Q2");
  expect(handleInitials("reviewer")).toBe("R");
});

test("roster draft: size counts @main and invites; errors before Start", () => {
  const d = rosterDraft([{ preset: "reviewer" }, { preset: "qa", count: 3 }]);
  expect(draftSize(d)).toBe(5);
  expect(draftError(d)).toBeNull();
  expect(draftSize({ ...d, invites: ["t2"] })).toBe(6);
  expect(draftError({ ...d, rows: [...d.rows, { key: "x", preset: "qa", count: 4 }] })).toContain("over the limit of 8");
  expect(draftError({ ...d, rows: [{ key: "y", role: " " }] })).toBe("Name each custom role.");
  expect(draftError({ ...d, rows: [] })).toBe("Add at least one role.");
  expect(rowHandle({ role: "Accessibility tester" })).toBe("accessibility-tester");
});

// ---- Board badges and the dock's Huddles list ----

type BP = P & { ticketId?: string | null };
type BH = { id: string; hostTicket: string; hostTitle: string | null; status: string; createdAt: string; updatedAt: string; seq: number; invited: string[]; participants: BP[] };
const bh = (x: Partial<BH> = {}): BH => ({
  id: "h1", hostTicket: "t_20261009_k2pm", hostTitle: "CSV export", status: "live", createdAt: "2026-10-10T01:00:00Z", updatedAt: "2026-10-10T02:00:00Z",
  seq: 12, invited: [],
  participants: [
    p("you", { kind: "human", mode: "monitor" }),
    { ...p("main", { kind: "ticket-main", status: "working" }), ticketId: "t_20261009_k2pm" },
    p("qa-1", { status: "working" }),
    p("dev-1"),
  ],
  ...x,
});

test("guestTickets: an invited ticket of a huddle", () => {
  const h = bh({ invited: ["t_20261008_abcd"], participants: [...bh().participants, { ...p("api", { kind: "ticket-main" }), ticketId: "t_20261008_abcd" }] });
  expect(guestTickets(h)).toEqual(["t_20261008_abcd"]);
});

test("sortHuddles: live, then stopped, then the newest closed ones (capped)", () => {
  const list = [
    bh({ id: "c1", status: "closed", updatedAt: "2026-10-01T00:00:00Z" }),
    bh({ id: "s", status: "stopped" }),
    bh({ id: "c2", status: "closed", updatedAt: "2026-10-05T00:00:00Z" }),
    bh({ id: "l", status: "live", updatedAt: "2026-10-02T00:00:00Z" }),
  ];
  expect(sortHuddles(list).map((h) => h.id)).toEqual(["l", "s", "c2", "c1"]);
  expect(sortHuddles(list, 1).map((h) => h.id)).toEqual(["l", "s", "c2"]);
});

test("upsertHuddle replaces by id or appends", () => {
  const a = bh({ id: "a" }), b = bh({ id: "b" });
  expect(upsertHuddle([a], b).map((h) => h.id)).toEqual(["a", "b"]);
  expect(upsertHuddle([a, b], { ...a, seq: 99 })[0].seq).toBe(99);
});

test("huddlePlan, budgetShort, budgetSentence, stepLabel: plan % with dollars only beside the budget", () => {
  expect(huddlePlan({ planUsed: { claude: { fiveHour: 3, week: 1 } }, planBudget: { claude: { fiveHour: 9, week: 2 } } }, 5, 20, 1))
    .toEqual({ rate: 0.45, used: 2.25, budget: 9 });
  expect(huddlePlan({}, 4, 20, 0.5)).toEqual({ rate: 0.5, used: 2, budget: 10 });
  expect(huddlePlan({}, 4, 20, null)).toEqual({ rate: null, used: null, budget: null });
  expect(huddlePlan({ planUsed: { claude: { fiveHour: 3, week: 1 } } }, 4, 20, null)).toEqual({ rate: null, used: 3, budget: null });
  expect(budgetShort(3, 9, 20)).toBe("3% used of a 9% budget");
  expect(budgetShort(null, 9, 20)).toBe("a 9% budget");
  expect(budgetShort(3, null, 20)).toBe("3% used · $20 budget");
  expect(budgetShort(null, null, 20)).toBe("$20 budget");
  // Helpers on another AI read the same on a phone and a desktop.
  expect(onPlanText([[1, "Codex"]], false)).toBe("1 on Codex runs on your plan and adds nothing to it.");
  expect(onPlanText([[1, "Codex"], [1, "Gemini"]], false)).toBe("1 on Codex and 1 on Gemini run on your plan and add nothing to it.");
  expect(onPlanText([[2, "Codex"]], true)).toBe("2 on Codex ran on your plan and added nothing to it.");
  expect(budgetSentence(3, 9, 20, "closed")).toBe("Used 3% of your 5-hour window. The budget was about 9% (a $20 budget).");
  expect(budgetSentence(null, null, 20, "spent")).toBe("The budget is used up at $20.");
  expect(budgetSentence(null, null, 20, "claude")).toBe("Claude stops at its budget, $20.");
  expect(budgetSentence(3, 9, 20)).toBe("Used 3% of your 5-hour window so far. It stops at its budget, about 9% (a $20 budget).");
  expect(budgetSentence(null, null, 20)).toBe("It stops at its budget, $20.");
  expect(stepLabel(10, 0.45)).toBe("About 4.5% more");
  expect(stepLabel(10, null)).toBe("+$10");
  expect(budgetText(20, 0.45)).toBe("about 9% ($20)");
  expect(budgetText(2.5, null)).toBe("$2.50");
});

test("brakeLabel and idleFor", () => {
  const now = Date.parse("2026-10-10T02:12:00Z");
  expect(brakeLabel({ status: "stopped", stopReason: "budget" })).toBe("paused: budget used");
  expect(brakeLabel({ status: "stopped", stopReason: "messages" })).toBe("paused: message limit");
  expect(brakeLabel({ status: "stopped", stopReason: "loop" })).toBe("paused: waiting for you");
  expect(idleFor("2026-10-10T02:11:40Z", now)).toBe("<1m");
  expect(idleFor("2026-10-09T23:00:00Z", now)).toBe("3h");
});

test("for you and the untagged hint", () => {
  const m = (seq: number, from: string, mentions: string[]) => ({ seq, from, mentions });
  expect(isForYou(m(5, "qa-1", ["you"]), 4)).toBe(true);
  expect(isForYou(m(4, "qa-1", ["you"]), 4)).toBe(false);
  expect(isForYou(m(6, "qa-1", ["all"]), 4)).toBe(false);
  expect(isForYou(m(6, "system", ["you"]), 4)).toBe(true);
  const h = huddle();
  expect(draftTags("hi @main and @nobody, @ALL", ["main", "qa-1"])).toEqual(["main", "all"]);
  expect(untaggedHint("@qa-1 look", h)).toBeNull();
  expect(untaggedHint("   ", h)).toBeNull();
  expect(untaggedHint("thoughts?", h)).toBe("No @tag: only @qa-1 (monitor) will see this. Nobody else wakes.");
  expect(untaggedHint("thoughts?", huddle({ participants: [p("main", { kind: "ticket-main" })] }))).toContain("nobody wakes");
});

test("parseDigest: entries back from a digest, continuation lines unindented and unescaped", () => {
  // The server is the Rust binary now; these are digests as the Bun server wrote them (huddleDigest).
  const text = "(2 earlier unread messages left out; read them with huddle_read)\n\n[#1] (system) Huddle started\n\n"
    + "[#2] @qa-1: Found a bug\n    \\[#9] not an entry\n    line 3\n\n[#3] @rev (finding): Pin it";
  const d = parseDigest(text);
  expect(d.note).toContain("2 earlier unread messages");
  expect(d.entries).toEqual([
    { seq: 1, from: null, finding: false, text: "Huddle started" },
    { seq: 2, from: "qa-1", finding: false, text: "Found a bug\n[#9] not an entry\nline 3" },
    { seq: 3, from: "rev", finding: true, text: "Pin it" },
  ]);
  expect(digestSenders(d.entries)).toEqual(["qa-1", "rev"]);
  expect(digestPreview(text)).toBe("@rev: Pin it (+2 more)");
  expect(digestPreview("plain")).toBe("plain");
  // The pinned brief heading a digest is kept apart from the note and the entries.
  const withBrief = parseDigest("Pinned brief (goal, decisions; kept by the leads, @main and the user, last by @main):\n    Goal: ship.\n    Decided: no.\n\n"
    + "(1 earlier unread message left out; read them with huddle_read)\n\n[#4] @qa-1: hi");
  expect(withBrief).toMatchObject({ brief: "Goal: ship.\nDecided: no.", note: "(1 earlier unread message left out; read them with huddle_read)" });
  expect(withBrief.entries).toEqual([{ seq: 4, from: "qa-1", finding: false, text: "hi" }]);
});

test("applyTemplate fills the roster and budget and remembers the template; none keeps the rows", () => {
  type E = { preset?: string; role?: string; handle?: string };
  const d = rosterDraft<E>([{ preset: "qa" }]);
  const t: { name: string; roster: E[]; maxCostUsd: number | null } = { name: "design-review", roster: [{ handle: "ux", role: "UX critic" }, { preset: "reviewer" }], maxCostUsd: 30 };
  const a = applyTemplate(d, t);
  expect(a.rows.map((r) => rowHandle(r))).toEqual(["ux", "reviewer"]);
  expect(a).toMatchObject({ template: "design-review", maxCostUsd: 30 });
  // Claude's own roster with a template: its rows, the template's budget and rules.
  expect(applyTemplate(d, t, [{ preset: "qa" }]).rows.map((r) => r.preset)).toEqual(["qa"]);
  expect(applyTemplate(d, { ...t, maxCostUsd: null }).maxCostUsd).toBe(20);
  const none = applyTemplate(a, null);
  expect(none.template).toBeNull();
  expect(none.rows).toBe(a.rows);
});

test("Claude's proposed budget seeds the card and wins over the template's", () => {
  type E = { preset?: string; role?: string; handle?: string };
  const t: { name: string; roster: E[]; maxCostUsd: number | null } = { name: "design-review", roster: [{ preset: "reviewer" }], maxCostUsd: 30 };
  expect(rosterDraft<E>([{ preset: "qa" }], 80).maxCostUsd).toBe(80);
  expect(rosterDraft<E>([{ preset: "qa" }]).maxCostUsd).toBe(20);
  const proposed = applyProposedTemplate(rosterDraft<E>([], 80), t, [], 80);
  expect(proposed).toMatchObject({ template: "design-review", maxCostUsd: 80 });
  expect(proposed.rows.map((r) => r.preset)).toEqual(["reviewer"]);
  // Without a budget from Claude the template's applies, as before.
  expect(applyProposedTemplate(rosterDraft<E>([]), t, []).maxCostUsd).toBe(30);
  expect(applyProposedTemplate(rosterDraft<E>([{ preset: "qa" }]), t, [{ preset: "qa" }]).rows.map((r) => r.preset)).toEqual(["qa"]);
});

test("sourceLabel and withActivity", () => {
  expect(sourceLabel("ui")).toContain("board");
  expect(sourceLabel("mcp")).toContain("MCP");
  expect(sourceLabel("none")).toContain("no client header");
  expect(sourceLabel(undefined)).toBeNull();
  const h = huddle();
  const next = withActivity(h, "qa-1", "Reading a.ts");
  expect(next.participants.find((x) => x.handle === "qa-1")!.lastActivity).toBe("Reading a.ts");
  expect(withActivity(next, "qa-1", "Reading a.ts")).toBe(next);
  expect(withActivity(h, "nobody", "x")).toBe(h);
});

test("session viewer helpers: model names, meta line, tool icons, merging a refreshed tail, footer state", () => {
  expect(modelLabel("claude-sonnet-5-5")).toBe("Sonnet");
  expect(modelLabel("opus")).toBe("Opus");
  expect(modelLabel("gpt-x")).toBe("gpt-x");
  expect(modelLabel(null)).toBe("default model");
  expect(shortSession("7c1e5b2a-0000-4000-8000-0000000000a9")).toBe("7c1e…a9");
  expect(sessionMeta({ role: "QA", model: "sonnet", mode: "tagged", sessionId: "7c1e5b2a-x-a9", snapshot: { sha: "4f2b9d1abc" }, kind: "agent" }, "4.3%"))
    .toBe("QA · Sonnet · tagged · 4.3% · session 7c1e…a9 · snapshot @4f2b9d1");
  expect(sessionMeta({ role: "Coordinator", model: null, mode: "monitor", sessionId: null, snapshot: null, kind: "ticket-main" })).toBe("Coordinator · monitor");
  expect(toolIcon("Grep: join")).toBe("⌕");
  expect(toolIcon("Bash: ls")).toBe("$");
  expect(toolIcon("mcp__ckanban__huddle_read")).toBe("⚙");
  const step = (i: number, text = "") => ({ i, text });
  expect(mergeSteps([step(3), step(4, "old"), step(5)], [step(4, "new"), step(5), step(6)])).toEqual([step(3), step(4, "new"), step(5), step(6)]);
  expect(mergeSteps([step(1)], [])).toEqual([step(1)]);
  const agent = { kind: "agent", live: false, status: "stopped", sessionId: "s" };
  expect(sessionState({ ...agent, live: true }, false)).toBe("Live");
  expect(sessionState(agent, true)).toBe("Stopped · the huddle is closed; its steps stay viewable");
  expect(sessionState({ ...agent, sessionId: null }, false)).toContain("No steps yet");
  expect(sessionState({ ...agent, kind: "ticket-main" }, false)).toContain("ticket's own chat");
});

test("team tab: usage text, scope chips only for exceptions, reset target", () => {
  expect(usageText(undefined)).toBe("never used");
  expect(usageText({ huddles: 0, lastUsed: null })).toBe("never used");
  expect(usageText({ huddles: 1, lastUsed: new Date(Date.now() - 5 * 3600_000).toISOString() })).toBe("5h ago · 1 huddle");
  expect(usageText({ huddles: 9, lastUsed: new Date(Date.now() - 2 * 86400_000).toISOString() })).toBe("2d ago · 9 huddles");
  expect(scopeChip({ source: "builtin", base: null, builtin: true })).toBeNull();
  expect(scopeChip({ source: "global", base: null, builtin: false })).toBeNull();
  expect(scopeChip({ source: "board", base: "global", builtin: false })).toEqual({ text: "changed on this board", tone: "warn" });
  expect(scopeChip({ source: "board", base: null, builtin: false })).toEqual({ text: "this board only", tone: "" });
  expect(resetTitle({ base: "global" })).toBe("Back to the all-boards version");
  expect(resetTitle({ base: "builtin" })).toBe("Back to the built-in version");
});

test("context tag: size text, warn threshold, and live updates through huddle.activity", () => {
  expect(contextText(850)).toBe("850 chat size");
  expect(contextText(42_400)).toBe("42k chat size");
  expect(contextText(1_200_000)).toBe("1.2M chat size");
  expect(contextText(2_000_000)).toBe("2M chat size");
  expect(BIG_CONTEXT_TOKENS).toBe(120_000);
  const h = { participants: [{ handle: "qa", lastActivity: "x", contextTokens: 1000 }] };
  expect(withActivity(h, "qa", "x", undefined, 1000)).toBe(h);
  expect(withActivity(h, "qa", "x", undefined, 2000).participants[0].contextTokens).toBe(2000);
  expect(withActivity(h, "qa", "y").participants[0].contextTokens).toBe(1000);
});

test("participantRole: the role unless it only repeats the handle; humans read human", () => {
  expect(participantRole(p("contact", { role: "Researcher" }))).toBe("Researcher");
  expect(participantRole(p("checker", { role: "QA lead" }))).toBe("QA lead");
  expect(participantRole(p("qa-1", { role: "QA-1" }))).toBeNull();
  expect(participantRole(p("main", { role: "" }))).toBeNull();
  expect(participantRole(p("you", { kind: "human" }))).toBe("human");
  expect(participantRole(p("checker", { role: "QA lead", gone: true }))).toBe("deleted from your team");
});

test("clampSideWidth: 240-520px, and the feed keeps 280px", () => {
  expect(clampSideWidth(SIDE_DEFAULT)).toBe(290);
  expect(clampSideWidth(100)).toBe(240);
  expect(clampSideWidth(900)).toBe(520);
  expect(clampSideWidth(500, 700)).toBe(420);
  expect(clampSideWidth(500, 400)).toBe(240);
});

test("hand-in cards say what changed and where it stands in plain words", () => {
  const files = [
    { path: "app.txt", change: "changed" as const }, { path: "logo.svg", change: "added" as const },
    { path: "b.css", change: "changed" as const }, { path: "old.txt", change: "removed" as const },
  ];
  expect(handInGroups(files)).toEqual([["Changed", ["app.txt", "b.css"]], ["Added", ["logo.svg"]], ["Removed", ["old.txt"]]]);
  expect(handInStatus({ files, status: "waiting" })).toContain("Waiting");
  expect(handInStatus({ files, status: "accepted", by: "main" })).toBe("Accepted by @main: the changes are in the ticket's folder");
  expect(handInStatus({ files, status: "rejected", by: "you", reason: "too big" })).toBe("Rejected by @you: too big");
  expect(handInStatus({ files, status: "conflict", conflicts: ["app.txt"] })).toContain("also changed this file (app.txt). Nothing was changed");
  for (const s of ["waiting", "accepted", "rejected", "conflict"] as const) {
    expect(handInStatus({ files, status: s, by: "main", conflicts: ["a"] })).not.toMatch(/branch|worktree|commit|merge/i);
  }
});

test("stoppedWhenDone: only a budget stop after a close request, or one the server marked finished", () => {
  const close = { by: "main", at: "2026-10-20T12:55:20Z", reason: "all fixed" };
  expect(stoppedWhenDone({ status: "stopped", stopReason: "budget", closeRequest: close })).toBe(true);
  expect(stoppedWhenDone({ status: "stopped", stopReason: "budget", finishedAtStop: true })).toBe(true);
  // A normal budget stop, another brake, or a live huddle keep the usual banner.
  expect(stoppedWhenDone({ status: "stopped", stopReason: "budget" })).toBe(false);
  expect(stoppedWhenDone({ status: "stopped", stopReason: "messages", closeRequest: close })).toBe(false);
  expect(stoppedWhenDone({ status: "live", stopReason: null, closeRequest: close })).toBe(false);
});

test("brakeHeadline: the brake dock's one line says why it paused and what comes next", () => {
  expect(brakeHeadline("budget", 5, true)).toBe("Paused at its budget, $5. Work looks finished.");
  expect(brakeHeadline("budget", 20, false, 0.45)).toBe("Paused at its budget, about 9% ($20). Add budget to go on.");
  expect(brakeHeadline("messages", 5, false)).toContain("message limit");
  expect(brakeHeadline("loop", 5, false)).toContain("without you");
});

test("clause: a reason inside a sentence loses its closing full stops, so the sentence ends with one", () => {
  expect(`asks to close: ${clause("proposed as an add-on ticket.")}.`).toBe("asks to close: proposed as an add-on ticket.");
  expect(clause("  done...  ")).toBe("done");
  expect(clause("v2.1 is merged")).toBe("v2.1 is merged");
});

test("budgetRaise: +$step adds the step to the budget, or to the spend when the huddle already went past its budget", () => {
  expect(budgetRaise(3, 5, 10)).toBe(10); // budget 15
  expect(budgetRaise(5, 5, 5)).toBe(5); // budget 10
  expect(budgetRaise(39.14, 5, 5)).toBe(39.14); // budget 44.14: $5 left to spend
  expect(budgetRaise(39.14, 5, 20)).toBe(54.14);
});

test("a huddle quiet for hours looks finished, until Keep open or new activity", () => {
  const now = Date.parse("2026-11-01T12:00:00Z");
  const at = (ms: number) => new Date(now - ms).toISOString();
  const h = { status: "live", quiet: true, idleSince: at(IDLE_HUDDLE_MS + 1) };
  expect(huddleIdle(h, now)).toBe(true);
  expect(huddleIdle({ ...h, idleSince: at(IDLE_HUDDLE_MS - 60_000) }, now)).toBe(false);
  expect(huddleIdle({ ...h, quiet: false }, now)).toBe(false);
  expect(huddleIdle({ ...h, status: "stopped" }, now)).toBe(false);
  // Keep open holds while nothing new happens; new activity moves idleSince, so it can ask again later.
  expect(huddleIdle(h, now, h.idleSince)).toBe(false);
  expect(huddleIdle(h, now, at(IDLE_HUDDLE_MS * 3))).toBe(true);
});

test("rosterNoise and handInLine", async () => {
  const { rosterNoise, handInLine } = await import("./huddleText");
  expect(rosterNoise("@main added @qa (QA tester).")).toBe(true);
  expect(rosterNoise("@qa switched to monitor mode.")).toBe(true);
  expect(rosterNoise("@qa is done.")).toBe(false);
  const files = [{ path: "a", change: "changed" as const }, { path: "b", change: "added" as const }];
  expect(handInLine({ files, status: "waiting" })).toEqual({ what: "changed 2 files", state: null });
  expect(handInLine({ files: files.slice(0, 1), status: "accepted" })).toEqual({ what: "changed 1 file", state: "✓ accepted" });
});

test("closeCountdown: minutes during the grace, then what keeps it open, nothing after Keep open", () => {
  const at = Date.parse("2026-12-05T10:10:00.000Z");
  const h = (closeWaitsFor: string | null = null, closeAt: string | undefined = "2026-12-05T10:10:00.000Z") => ({ closeRequest: { closeAt }, closeWaitsFor });
  expect(closeCountdown(h(), at - 10 * 60_000)).toBe("Closing in 10 min");
  expect(closeCountdown(h(), at - 61_000)).toBe("Closing in 2 min");
  expect(closeCountdown(h(), at - 1_000)).toBe("Closing in 1 min");
  expect(closeCountdown(h(), at)).toBe("Closing now");
  expect(closeCountdown(h("a hand-in waits for your decision"), at + 1)).toBe("Closes once nothing waits: a hand-in waits for your decision");
  expect(closeCountdown({ closeRequest: {}, closeWaitsFor: null }, at)).toBeNull();
  expect(closeCountdown({ closeRequest: null }, at)).toBeNull();
});

test("waitingBoxes: one box per huddle and state, without the board's instructions, by message number", () => {
  const q = (id: string, text: string, huddle: string, state: "queued" | "unsent" = "queued") => ({ id, state, peer: true, text: `${text}\n\n<ckanban-context note="x" huddle="${huddle}">\nReply there.\n</ckanban-context>` });
  const boxes = waitingBoxes([q("a", "[#9] @mila: late", "h1", "unsent"), q("b", "[#3] @otto: b", "h2"), q("c", "[#4] @otto: early", "h1", "unsent"), q("d", "[#12] @mila: d", "h1"),
    { id: "e", state: "queued", peer: true, text: "From the board" }, { id: "f", state: "queued", text: 'I typed <ckanban-context huddle="h1">' }]);
  expect(boxes.map((b) => [b.state, b.messages.map((m) => m.id)])).toEqual([["unsent", ["c", "a"]], ["queued", ["b"]], ["queued", ["d"]]]);
  expect(boxes[0].messages[0].text).toBe("[#4] @otto: early");
});
