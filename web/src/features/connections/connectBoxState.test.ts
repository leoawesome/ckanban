import { expect, test } from "bun:test";
import type { McpServer } from "../../lib/api/types/connections";
import { CONNECTOR_POLL_GAP_MS, CONNECTOR_POLL_MS, connectBoxState, nextCheckIn, reasonSentence, recheckLoop } from "./connectBoxState";

const srv = (name: string, over: Partial<McpServer> = {}): McpServer => ({
  name, target: "", transport: "http", scope: "user", status: "needs_auth", message: null, attention: false, login: null,
  boards: [], move: { can: false, why: null }, leftover: null, ...over,
});
const waiting = { state: "waiting" as const, url: null, error: null, startedAt: "", claudeAi: false, canPaste: false };

test("connectBoxState: answered, replaced and loading boxes", () => {
  const base = { servers: [srv("linear")], service: "linear", signing: false };
  expect(connectBoxState({ ...base, answered: { state: "connected" } })).toBe("connected");
  expect(connectBoxState({ ...base, answered: { state: "skipped" } })).toBe("skipped");
  // An answer wins over being replaced; an unanswered older box is closed.
  expect(connectBoxState({ ...base, answered: { state: "skipped" }, old: true })).toBe("skipped");
  expect(connectBoxState({ ...base, old: true })).toBe("old");
  expect(connectBoxState({ ...base, servers: null })).toBe("loading");
  expect(connectBoxState({ ...base, service: "gone" })).toBe("missing");
});

test("connectBoxState: asking, signing in, failed and connected", () => {
  const one = (s: McpServer, signing = false) => connectBoxState({ servers: [s], service: s.name, signing });
  expect(one(srv("linear"))).toBe("asking");
  expect(one(srv("claude.ai Gmail", { scope: "claude.ai", transport: null }))).toBe("asking");
  // This box's Connect, or a sign-in started elsewhere (Connections).
  expect(one(srv("linear"), true)).toBe("signing");
  expect(one(srv("linear", { login: waiting }))).toBe("signing");
  expect(one(srv("linear", { login: { ...waiting, state: "failed" } }))).toBe("failed");
  // Connected: ready (the box tells Claude by itself only after its own Connect).
  expect(one(srv("linear", { status: "connected" }), true)).toBe("ready");
  expect(one(srv("linear", { status: "connected" }))).toBe("ready");
  // No sign-in can fix a program on this Mac, or a tool waiting for an approval.
  expect(one(srv("files", { transport: "stdio", status: "failed" }))).toBe("cant");
  expect(one(srv("proj", { status: "pending" }))).toBe("cant");
});

test("Claude's reason reads as its own sentence", () => {
  expect(reasonSentence("to read the subject of the newest email in your inbox (read only)")).toBe("To read the subject of the newest email in your inbox (read only).");
  expect(reasonSentence("I need it to find the invoice.")).toBe("I need it to find the invoice.");
  expect(reasonSentence("  Can I read your mail?  ")).toBe("Can I read your mail?");
  expect(reasonSentence('It said "done."')).toBe('It said "done."');
  expect(reasonSentence("")).toBe("");
});

test("nextCheckIn: one period from the start of the last check, never less than the gap", () => {
  expect(nextCheckIn(1_000, 1_000)).toBe(CONNECTOR_POLL_MS);
  expect(nextCheckIn(1_000, 3_000)).toBe(CONNECTOR_POLL_MS - 2_000);
  // A check slower than the period: the next one starts a short gap after it ends.
  expect(nextCheckIn(1_000, 9_000)).toBe(CONNECTOR_POLL_GAP_MS);
  expect(CONNECTOR_POLL_MS).toBeGreaterThanOrEqual(3_000);
  expect(CONNECTOR_POLL_MS).toBeLessThanOrEqual(4_000);
});

/** Fake clock: timers fire in order as time moves on; checks finish when `finish` is called. */
function fakeClock() {
  let now = 0;
  let id = 0;
  const timers = new Map<number, { at: number; f: () => void }>();
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return {
    timers: {
      now: () => now,
      set: (f: () => void, ms: number) => { timers.set(++id, { at: now + ms, f }); return id; },
      clear: (t: unknown) => { timers.delete(t as number); },
    },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].f();
        await flush();
      }
      now = end;
      await flush();
    },
    pending: () => timers.size,
  };
}

test("recheckLoop: checks every period from the start, at once on return, one at a time, and gives up", async () => {
  const clock = fakeClock();
  const starts: number[] = [];
  let finish: (() => void) | null = null;
  let gaveUp = false;
  const loop = recheckLoop({
    timers: clock.timers,
    forMs: 60_000,
    check: () => { starts.push(clock.timers.now()); return new Promise<void>((r) => { finish = r; }); },
    giveUp: () => { gaveUp = true; },
  });
  await clock.advance(CONNECTOR_POLL_MS);
  expect(starts).toEqual([CONNECTOR_POLL_MS]);
  // The check takes 2 s: the next starts one period after this one started, not after it ended.
  await clock.advance(2_000);
  finish!();
  await clock.advance(0);
  await clock.advance(CONNECTOR_POLL_MS - 2_000);
  expect(starts).toEqual([CONNECTOR_POLL_MS, 2 * CONNECTOR_POLL_MS]);
  // The user comes back while a check runs that started long ago: one more runs right after it, once.
  await clock.advance(1_500);
  loop.now();
  loop.now();
  expect(starts.length).toBe(2);
  finish!();
  await clock.advance(0);
  expect(starts.length).toBe(3);
  // Coming back between checks runs one at once; a second signal at the same moment adds nothing.
  finish!();
  await clock.advance(100);
  const before = starts.length;
  loop.now();
  loop.now();
  await clock.advance(0);
  expect(starts.length).toBe(before + 1);
  finish!();
  // After forMs it stops and gives up.
  for (let i = 0; i < 30 && !gaveUp; i++) { await clock.advance(CONNECTOR_POLL_MS); finish?.(); }
  expect(gaveUp).toBe(true);
  expect(clock.pending()).toBe(0);
  loop.now();
  expect(gaveUp).toBe(true);
});

test("recheckLoop: stop ends it, even with a check under way", async () => {
  const clock = fakeClock();
  let n = 0;
  let finish: (() => void) | null = null;
  const loop = recheckLoop({ timers: clock.timers, check: () => { n++; return new Promise<void>((r) => { finish = r; }); }, giveUp: () => {} });
  await clock.advance(CONNECTOR_POLL_MS);
  loop.stop();
  finish!();
  await clock.advance(10 * CONNECTOR_POLL_MS);
  loop.now();
  expect(n).toBe(1);
  expect(clock.pending()).toBe(0);
});
