// The page's "is the board answering" check (web/src/lib/boardDown.ts): a blip shows nothing, a few seconds down
// shows "restarting itself", 5 minutes down "couldn't restart", and an answer clears it.
import { expect, test } from "bun:test";
import { GIVE_UP_MS, PROBE_SLOW_MS, SHOW_MS, createBoardDown, type DownTimers } from "./boardDown";

function setup() {
  let now = 0;
  let next = 1;
  const jobs = new Map<number, { at: number; fn: () => void }>();
  const timers: DownTimers = {
    now: () => now,
    setTimeout: (fn, ms) => (jobs.set(next, { at: now + ms, fn }), next++),
    clearTimeout: (id) => void jobs.delete(id as number),
  };
  let up = false;
  let probes = 0;
  const down = createBoardDown({ probe: async () => (probes++, up), timers });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  async function advance(ms: number) {
    const end = now + ms;
    for (;;) {
      let due: [number, { at: number; fn: () => void }] | null = null;
      for (const e of jobs) if (e[1].at <= end && (!due || e[1].at < due[1].at)) due = e;
      if (!due) break;
      jobs.delete(due[0]);
      now = due[1].at;
      due[1].fn();
      await tick();
    }
    now = end;
    await tick();
  }
  return { down, advance, tick, setUp: (v: boolean) => (up = v), probes: () => probes, pending: () => jobs.size };
}

test("a blip that answers at once shows nothing", async () => {
  const t = setup();
  t.setUp(true);
  t.down.suspect();
  expect(t.down.state()).toBe("checking");
  await t.tick();
  expect(t.down.state()).toBe("up");
  expect(t.pending()).toBe(0);
});

test("down a few seconds shows the restarting strip, and an answer clears it", async () => {
  const t = setup();
  t.down.suspect();
  await t.tick();
  expect(t.down.state()).toBe("checking");
  await t.advance(SHOW_MS - 1);
  expect(t.down.state()).toBe("checking");
  await t.advance(1);
  expect(t.down.state()).toBe("down");
  t.setUp(true);
  await t.advance(2000);
  expect(t.down.state()).toBe("up");
  expect(t.pending()).toBe(0);
});

test("back before the strip would show: it never shows", async () => {
  const t = setup();
  t.down.suspect();
  await t.tick();
  t.setUp(true);
  await t.advance(SHOW_MS);
  expect(t.down.state()).toBe("up");
});

test("5 minutes down: gave up; Try again asks at once and stays red while still down", async () => {
  const t = setup();
  t.down.suspect();
  await t.advance(GIVE_UP_MS);
  expect(t.down.state()).toBe("gaveUp");
  const before = t.probes();
  expect(await t.down.retry()).toBe(false);
  expect(t.probes()).toBe(before + 1);
  expect(t.down.state()).toBe("gaveUp");
  t.setUp(true);
  expect(await t.down.retry()).toBe(true);
  expect(t.down.state()).toBe("up");
});

test("after giving up it keeps asking quietly, slower", async () => {
  const t = setup();
  t.down.suspect();
  await t.advance(GIVE_UP_MS);
  const before = t.probes();
  await t.advance(PROBE_SLOW_MS);
  expect(t.probes()).toBe(before + 1);
  t.setUp(true);
  await t.advance(PROBE_SLOW_MS);
  expect(t.down.state()).toBe("up");
});

test("a request that gets an answer, or a second failure, while checking", async () => {
  const t = setup();
  t.down.suspect();
  t.down.suspect();
  await t.tick();
  expect(t.probes()).toBe(1);
  t.down.answered();
  expect(t.down.state()).toBe("up");
  expect(t.pending()).toBe(0);
});
