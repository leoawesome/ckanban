import { describe, expect, test } from "bun:test";
import type { ProviderInfo } from "../../lib/api/types/providers";
import { aiBylines, aiNote, aiSplit, choiceText, lookFirst, seatView, sheetText, type SeatAiLike as SeatAi, type SeatPerson as HuddleParticipant } from "./runningSeatText";

const providers = [
  { id: "claude", name: "Claude", models: [] },
  { id: "codex", name: "Codex", models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra", efforts: [], default: false }, { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", efforts: [], default: true }] },
] as unknown as ProviderInfo[];
const clock = () => "14:20";
const ai = (x: Partial<SeatAi> = {}): SeatAi => ({
  saved: { provider: "codex", model: "gpt-6.3-astra", effort: "high", picked: false, from: "teammate" },
  now: { provider: "codex", model: "gpt-6.3-astra", effort: "high" }, state: "saved", until: null, reason: null, line: null, onPlan: true, newFromGallery: false, ...x,
});
const p = (x: Partial<HuddleParticipant>): HuddleParticipant => ({ handle: "qa", kind: "agent", status: "idle", mode: "tagged", preset: "qa", ...x } as HuddleParticipant);
const fellBack = ai({ state: "fallback", now: { provider: "claude", model: "opus", effort: "high" }, reason: "Codex hit its usage limit", onPlan: false });
const paused = ai({ state: "paused", until: "2026-12-16T06:20:00Z", reason: "Codex and Claude hit their usage limit" });

describe("seatView", () => {
  test("idle seat sleeps till called; no look needed", () => {
    expect(seatView(p({ ai: ai() }), { closed: false, waitingOnYou: false })).toMatchObject({ flag: null, status: "asleep till called", tone: "muted" });
  });
  test("paused seat waits till its time, warn, limit tag", () => {
    expect(seatView(p({ status: "paused", ai: paused }), { closed: false, waitingOnYou: false, clock }))
      .toMatchObject({ flag: "paused", status: "waits till 14:20", short: "till 14:20", tone: "warn", tag: { kind: "warn" } });
  });
  test("fallen-back seat keeps its work line and says the AI it is on in the strip", () => {
    expect(seatView(p({ status: "working", lastActivity: "Running tests", ai: fellBack }), { closed: false, waitingOnYou: false }))
      .toMatchObject({ flag: "fallback", status: "Running tests", short: "on Claude" });
  });
  test("new from the gallery and waiting on you", () => {
    expect(seatView(p({ ai: ai({ newFromGallery: true }) }), { closed: false, waitingOnYou: false })).toMatchObject({ flag: "new", tag: { kind: "new", label: "new" } });
    expect(seatView(p({ handle: "main", kind: "ticket-main" }), { closed: false, waitingOnYou: true })).toMatchObject({ flag: "you", status: "waiting on you" });
  });
  test("a closed huddle flags nothing", () => {
    expect(seatView(p({ status: "paused", ai: paused }), { closed: true, waitingOnYou: false }).flag).toBeNull();
  });
});

test("lookFirst puts you, paused, waiting, fallback, new first and keeps the rest in order", () => {
  const s = [null, "new", "fallback", null, "paused", "you"].map((flag, i) => ({ i, flag: flag as never }));
  expect(lookFirst(s).map((x) => x.i)).toEqual([5, 4, 2, 1, 0, 3]);
});

test("choiceText names the model, the AI's default when none is saved", () => {
  expect(choiceText({ provider: "codex", model: "gpt-6.3-astra", effort: "high" }, providers)).toBe("Codex · GPT-6.3 Astra · high");
  expect(choiceText({ provider: "codex", model: null, effort: "medium" }, providers, true)).toBe("Codex · GPT-6.1 Sol");
  expect(choiceText({ provider: "claude", model: "opus", effort: null }, providers)).toBe("Claude · Opus");
});

describe("sheetText", () => {
  test("fallback: Saved against Now and why, next huddle back on the saved AI", () => {
    const t = sheetText(p({ ai: fellBack }), providers);
    expect(t.rows).toEqual([["Saved", "Codex · GPT-6.3 Astra · high"], ["Now", "Claude · Opus · high"]]);
    expect(t.why).toBe("Codex hit its usage limit, so @qa is on Claude for the rest of this huddle. Its next huddle starts on Codex again.");
  });
  test("paused: when it carries on", () => {
    const t = sheetText(p({ ai: paused }), providers, clock);
    expect(t.rows[1]).toEqual(["Waits", "till 14:20"]);
    expect(t.why).toContain("waits till 14:20 and then picks up by itself");
  });
  test("a meeting that hasn't started: no limit, only when it starts", () => {
    const wait = ai({ state: "paused", until: paused.until, reason: "The meeting waits for everyone", line: "The meeting starts at 14:20, when everyone can come.", meeting: true });
    expect(sheetText(p({ ai: wait }), providers, clock).why).toBe("The meeting starts at 14:20, when everyone can come.");
    expect(seatView(p({ ai: wait, status: "paused" }), { closed: false, waitingOnYou: false, clock })).toMatchObject({ flag: null, tag: null, status: "starts 14:20" });
  });
  test("on its saved AI: one Runs on row; on Codex it is on your plan", () => {
    const t = sheetText(p({ ai: ai() }), providers);
    expect(t.rows[0]).toEqual(["Runs on", "Codex · GPT-6.3 Astra · high"]);
    expect(t.plan).toContain("On your Codex plan");
    expect(sheetText(p({ ai: ai({ newFromGallery: true }) }), providers).why).toContain("Added from the gallery");
  });
});

test("aiSplit counts helpers per AI; all on Claude gives null", () => {
  expect(aiSplit([p({ ai: ai() }), p({ handle: "r", provider: "claude" }), p({ handle: "main", kind: "ticket-main" })])).toEqual({ claude: 2, others: [["codex", 1]] });
  expect(aiSplit([p({ provider: "claude" })])).toBeNull();
});

describe("aiBylines", () => {
  const msgs = [
    { seq: 1, from: "qa", kind: "message" as const, provider: "codex", model: "gpt-6.3-astra" },
    { seq: 2, from: "system", kind: "system" as const },
    { seq: 3, from: "qa", kind: "message" as const, provider: "claude", model: "opus" },
    { seq: 4, from: "designer", kind: "message" as const, provider: "claude", model: null },
    { seq: 5, from: "main", kind: "message" as const },
  ];
  const seats = [p({ ai: fellBack }), p({ handle: "designer", ai: ai({ saved: { provider: "claude", model: null, effort: null, picked: false, from: "teammate" } }) })];
  test("only messages written on another AI than the seat's saved one name it", () => {
    expect([...aiBylines(msgs, seats, providers)]).toEqual([[3, "on Claude Opus"]]);
  });
  test("the message's own AI counts, not the fallback notes: a note on an earlier page changes nothing", () => {
    // Seat fell back, its note not loaded: a message it wrote on Codex before the fallback names no AI.
    expect([...aiBylines(msgs.filter((m) => m.seq === 1), seats, providers)]).toEqual([]);
    // Back on Codex later: a Codex message names none, an older Claude one still does.
    expect([...aiBylines([...msgs, { seq: 6, from: "qa", kind: "message", provider: "codex", model: null }], [p({ ai: ai() })], providers).keys()]).toEqual([3]);
  });
  test("a model left to the AI names its default", () => {
    expect(aiBylines([{ seq: 7, from: "designer", kind: "message", provider: "codex", model: null }], seats, providers).get(7)).toBe("on Codex GPT-6.1 Sol");
  });
});

test("aiNote tints limit, pause, back-on and gallery lines and names their faces", () => {
  const hs = ["main", "qa", "qa-lead", "you"];
  expect(aiNote("@qa is paused (Codex hit its usage limit). It reads this at 14:20.", hs)).toEqual({ tone: "warn", who: ["qa"] });
  expect(aiNote("Added @qa and @qa-lead from the gallery, on Codex.", hs)).toEqual({ tone: "info", who: ["qa", "qa-lead"] });
  expect(aiNote("@qa: Codex can run again. Back on Codex GPT-6.1 Sol.", hs)).toEqual({ tone: "ok", who: ["qa"] });
  // Signed out, not installed or Claude's budget spent: the same notes with another reason.
  for (const text of [
    "@qa: Codex isn't signed in. On Claude Opus 5.5 for the rest of this huddle.",
    "@qa: This huddle's budget for Claude is spent, and no other AI can run. Paused until 14:20; it carries on by itself then.",
    "@qa: Codex isn't signed in, and no other AI can run. Paused; it carries on by itself once one can (set one up in Settings).",
    "@qa: Codex isn't ready. Waiting for it until 14:20 (you picked Codex for @qa); if nothing else is going on meanwhile, it carries on with another AI.",
  ]) expect(aiNote(text, hs)).toEqual({ tone: "warn", who: ["qa"] });
  expect(aiNote("@qa joined", hs)).toBeNull();
});

describe("Claude account words", () => {
  const two = [{ id: "default", name: "A" }, { id: "b", name: "B" }];
  const onB = (x: Partial<SeatAi> = {}) => ai({
    saved: { provider: "claude", model: "opus", effort: "high", picked: true, from: "teammate", account: "b" },
    now: { provider: "claude", model: "opus", effort: "high", account: "b" }, onPlan: false, ...x,
  });
  test("a Claude seat names its account with two accounts, and none with one", async () => {
    const { seatChoiceText } = await import("./runningSeatText");
    expect(seatChoiceText(p({ ai: onB(), account: "b" }), providers, two, false)).toBe("Claude · account B · Opus · high");
    expect(seatChoiceText(p({ ai: onB(), account: "b" }), providers, [two[0]], false)).toBe("Claude · Opus · high");
    expect(seatChoiceText(p({ ai: onB(), account: "b" }), providers, null)).toBe("Claude · Opus");
    expect(choiceText({ provider: "codex", model: "gpt-6.3-astra", effort: null, account: "b" }, providers, true, two)).toBe("Codex · GPT-6.3 Astra");
  });
  test("@main names the account its ticket ran on", async () => {
    const { seatChoiceText } = await import("./runningSeatText");
    expect(seatChoiceText(p({ handle: "main", kind: "ticket-main", provider: "claude", account: "default" }), providers, two)).toBe("Claude · account A");
    expect(seatChoiceText(p({ handle: "main", kind: "ticket-main", provider: "claude", account: "default" }), providers, [two[0]])).toBe("Claude");
  });
  test("before its first run a seat shows its teammate's pick", async () => {
    const { seatChoiceText } = await import("./runningSeatText");
    const fresh = onB({ now: { provider: "claude", model: "opus", effort: "high", account: null } });
    expect(seatChoiceText(p({ ai: fresh, account: null }), providers, two)).toBe("Claude · account B · Opus");
  });
  test("moved to another account: the account it really ran on, in the strip, the sheet and the why", async () => {
    const { seatChoiceText } = await import("./runningSeatText");
    const moved = onB({ state: "fallback", now: { provider: "claude", model: "opus", effort: "high", account: "default" },
      reason: "Claude account B hit its usage limit", line: "Claude account B hit its usage limit. On account A for the rest of this huddle." });
    const seat = p({ status: "done", ai: moved, account: "default" });
    expect(seatChoiceText(seat, providers, two)).toBe("Claude · account A · Opus");
    expect(seatView(seat, { closed: false, waitingOnYou: false, accounts: two })).toMatchObject({ flag: "fallback", short: "on A" });
    const t = sheetText(seat, providers, clock, two);
    expect(t.rows).toEqual([["Saved", "Claude · account B · Opus · high"], ["Now", "Claude · account A · Opus · high"]]);
    expect(t.why).toBe("Claude account B hit its usage limit, so @qa is on account A for the rest of this huddle. Its next huddle starts on account B again.");
  });
  test("waiting for its picked account names the account", () => {
    const waiting = onB({ state: "waiting", until: "2026-12-16T06:20:00Z", reason: "Claude account B hit its usage limit" });
    expect(seatView(p({ status: "paused", ai: waiting }), { closed: false, waitingOnYou: false, clock, accounts: two }).status).toBe("waits for account B till 14:20");
    expect(sheetText(p({ status: "paused", ai: waiting }), providers, clock, two).why).toContain("You picked account B for @qa");
  });
  test("a teammate on any account shows one Runs on row with the account it got", () => {
    const any = onB({ saved: { provider: "claude", model: "opus", effort: "high", picked: false, from: "teammate", account: null },
      now: { provider: "claude", model: "opus", effort: "high", account: "default" } });
    expect(sheetText(p({ ai: any, account: "default" }), providers, clock, two).rows[0]).toEqual(["Runs on", "Claude · account A · Opus · high"]);
  });
});

test("@main with no AI listed but an account: its ticket ran on Claude", async () => {
  const { seatChoiceText } = await import("./runningSeatText");
  const two = [{ id: "default", name: "A" }, { id: "b", name: "B" }];
  expect(seatChoiceText(p({ handle: "main", kind: "ticket-main", account: "default" }), providers, two)).toBe("Claude · account A");
  expect(seatChoiceText(p({ handle: "main", kind: "ticket-main", account: null }), providers, two)).toBeNull();
});
