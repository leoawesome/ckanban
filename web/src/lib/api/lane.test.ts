import { afterEach, expect, test } from "bun:test";
import { api } from "./client";
import { lane } from "./lane";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** What the browser allows one address over HTTP/1.1; the live-updates stream always holds one of them. */
const FREE = 6 - 1;

/** Fetches as the browser sends them: `FREE` at a time, the rest wait. The calls in `slow` answer only at `finish`. */
function browser(slow: RegExp) {
  const sent: string[] = [];
  const queue: (() => void)[] = [];
  const held: (() => void)[] = [];
  let open = 0;
  let finished = false;
  const next = () => { while (open < FREE && queue.length) { open++; queue.shift()!(); } };
  globalThis.fetch = ((url: string) => new Promise<Response>((res) => {
    queue.push(() => {
      sent.push(url);
      const answer = () => { open--; res(Response.json({ url })); next(); };
      if (slow.test(url) && !finished) held.push(answer);
      else answer();
    });
    next();
  })) as unknown as typeof fetch;
  return { sent, finish: () => { finished = true; held.splice(0).forEach((f) => f()); } };
}

const AI = /providers|teammates|floating-ais|huddle-presets|learned/;
const openPage = () => [api.providers(), api.teammates("b"), api.floatingAis("b"), api.learnedCount("b"), api.huddlePresets("b"), api.teammates("b")];

test("older messages load while the calls that wait for the AIs' first check are still open", async () => {
  const b = browser(AI);
  const waiting = openPage();
  const page = api.conversation("b", "t_1", 100);
  const got = await Promise.race([page.then(() => "loaded"), Bun.sleep(200).then(() => "stuck")]);
  b.finish();
  await Promise.all(waiting);
  expect(got).toBe("loaded");
});

test("each waiting call still gets its own answer, also after one that failed", async () => {
  const b = browser(AI);
  const waiting = openPage() as Promise<any>[];
  b.finish();
  expect((await Promise.all(waiting)).map((r) => r.url.match(AI)![0])).toEqual(["providers", "teammates", "floating-ais", "learned", "huddle-presets", "teammates"]);
  globalThis.fetch = (async () => Response.json({ error: "no" }, { status: 500 })) as unknown as typeof fetch;
  expect((await Promise.allSettled(openPage())).map((r) => r.status)).toEqual(Array(6).fill("rejected"));
  browser(/never/);
  expect(await api.providers() as any).toEqual({ url: "/api/providers" });
});

test("calls that never answer lose their place, and answering late frees nothing twice", async () => {
  // The lane's own clock: a call gives up its place when the test says so, however slow the Mac is.
  const { setTimeout: realSet, clearTimeout: realClear } = globalThis;
  const timers: { ms?: number; fire: () => void }[] = [];
  globalThis.setTimeout = ((fire: () => void, ms?: number) => timers.push({ ms, fire })) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => { timers[id - 1]!.fire = () => {}; }) as unknown as typeof clearTimeout;
  try {
    const run = lane(1, 20);
    let late = (_: string) => {};
    const stuck = run(() => new Promise<string>((res) => { late = res; }));
    let went = false;
    const next = run(async () => { went = true; return "next"; });
    await Bun.sleep(5);
    expect([went, timers.map((t) => t.ms)]).toEqual([false, [20]]);
    timers[0]!.fire();
    expect(await next).toBe("next");
    late("late");
    expect(await stuck).toBe("late");
    let open = 0, most = 0;
    await Promise.all([1, 2, 3].map(() => run(async () => { most = Math.max(most, ++open); await Bun.sleep(1); open--; })));
    expect(most).toBe(1);
  } finally {
    Object.assign(globalThis, { setTimeout: realSet, clearTimeout: realClear });
  }
});
