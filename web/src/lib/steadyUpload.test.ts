// One upload over a bad line (steadyUpload.ts), with a clock of its own: when a try is ended, repeated or given up.
import { afterEach, expect, test } from "bun:test";
import { AT_ONCE, AT_ONCE_SHARED, STILL_MS, TICK_MS, steadyUpload, type Answer, type Arrived, type UploadDeps } from "./steadyUpload";

// Uploads share their places: one left open by a test would hold a place in the next.
const opened: AbortController[] = [];
const open = () => { const c = new AbortController(); opened.push(c); return c.signal; };
afterEach(async () => { for (const c of opened.splice(0)) c.abort(); await flush(); });

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

function world(opts: { size?: number; arrived?: (id: string, at: number) => Arrived | "hangs"; probe?: () => boolean; there?: () => boolean } = {}) {
  let now = 0, n = 0;
  const jobs = new Map<number, { at: number; fn: () => void }>();
  const timers = { setTimeout: (fn: () => void, ms: number) => { jobs.set(++n, { at: now + ms, fn }); return n; }, clearTimeout: (id: unknown) => { jobs.delete(id as number); } };
  const subs = new Set<() => void>();
  let state = "up";
  const tell = new Map<string, (bytes: number) => void>();
  const set = (s: string) => { state = s; for (const f of [...subs]) f(); };
  const tries: { id: string; at: number; signal: AbortSignal; moved: () => void; answer: (a: Partial<Answer>) => void; cut: () => void }[] = [];
  const deps: UploadDeps = {
    size: opts.size ?? 1000,
    timers,
    board: {
      state: () => state,
      suspect: () => { if (state === "up") set("checking"); },
      retry: async () => { const ok = opts.probe?.() ?? true; set(ok ? "up" : "down"); return ok; },
      subscribe: (fn) => { subs.add(fn); return () => { subs.delete(fn); }; },
    },
    send: (id, signal, moved) => new Promise((yes, no) => {
      signal.addEventListener("abort", () => no(new DOMException("Aborted", "AbortError")));
      tries.push({ id, at: now, signal, moved, answer: (a) => yes({ status: 201, statusText: "", body: { url: "/u", path: "/p" }, ...a }), cut: () => no(new TypeError("Failed to fetch")) });
    }),
    told: (id, fn) => { tell.set(id, fn); return () => { tell.delete(id); }; },
    boardThere: async () => opts.there?.() ?? true,
    arrived: (id) => {
      const a = opts.arrived?.(id, now) ?? null;
      return a === "hangs" ? new Promise(() => {}) : Promise.resolve(a);
    },
  };
  const pass = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      await flush();
      const next = [...jobs].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      jobs.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
    now = end;
    await flush();
  };
  return { deps, tries, tell, pass, set, jobs, now: () => now };
}
const ended = (p: Promise<unknown>) => { let r = "pending"; p.then(() => { r = "up"; }, (e) => { r = e.message; }); return () => r; };

test("a line that died silently: the try is ended after 20 s without a byte and goes again", async () => {
  const w = world({ arrived: () => "hangs" });
  const r = ended(steadyUpload(w.deps, open()));
  await w.pass(STILL_MS - 1);
  expect([w.tries.length, w.tries[0].signal.aborted]).toEqual([1, false]);
  await w.pass(2000);
  expect([w.tries.length, w.tries[0].signal.aborted, w.tries[1].id === w.tries[0].id]).toEqual([2, true, false]);
  w.tries[1].answer({});
  await flush();
  expect(r()).toBe("up");
  expect(w.jobs.size).toBe(0);
});

test("a slow upload that moves is never ended: the browser says 'all sent' at once, the board counts on for 10 minutes", async () => {
  // 100 bytes more every 6 s: under any fixed 20 s limit on the browser's own events this would be ended.
  const w = world({ size: 10_000, arrived: (_, at) => Math.min(10_000, Math.floor(at / 6000) * 100) });
  const r = ended(steadyUpload(w.deps, open()));
  await flush();
  w.tries[0].moved();
  await w.pass(600_000);
  expect([w.tries.length, w.tries[0].signal.aborted, r()]).toEqual([1, false, "pending"]);
  w.tries[0].answer({});
  await flush();
  expect(r()).toBe("up");
});

test("a line so full that no question gets an answer: the board's own word over the live connection keeps it going", async () => {
  // Seen on the practice board: 540 KB at 90 kbit/s, the question waited behind the photo itself.
  const w = world({ size: 10_000, arrived: () => "hangs" });
  steadyUpload(w.deps, open()).catch(() => {});
  await flush();
  for (let n = 1; n <= 100; n++) { await w.pass(6000); w.tell.get(w.tries[0].id)!(n * 50); }
  expect([w.tries.length, w.tries[0].signal.aborted]).toEqual([1, false]);
  // The same number again and again is no movement.
  for (let n = 0; n < 11; n++) { await w.pass(2000); w.tell.get(w.tries[0].id)?.(5000); }
  expect([w.tries.length, w.tries[0].signal.aborted, w.tell.size]).toEqual([2, true, 1]);
});

test("one that moves only by the browser's own count goes on too, also when the questions to the board get stuck", async () => {
  const w = world({ arrived: () => "hangs" });
  steadyUpload(w.deps, open()).catch(() => {});
  await flush();
  for (let i = 0; i < 20; i++) { await w.pass(STILL_MS - TICK_MS * 2); w.tries[0].moved(); }
  expect([w.tries.length, w.tries[0].signal.aborted]).toEqual([1, false]);
});

test("all bytes at the board, which is busy saving: not ended; the same count again and again is", async () => {
  const saving = world({ size: 500, arrived: () => 500 });
  steadyUpload(saving.deps, open()).catch(() => {});
  await saving.pass(120_000);
  expect(saving.tries.length).toBe(1);
  const stuck = world({ size: 500, arrived: () => 300 });
  steadyUpload(stuck.deps, open()).catch(() => {});
  await stuck.pass(40_000);
  expect(stuck.tries.length).toBe(2);
});

test("a board from before this change can't say how much arrived: nothing is ended", async () => {
  const w = world({ arrived: () => "unknown" });
  steadyUpload(w.deps, open()).catch(() => {});
  await w.pass(300_000);
  expect(w.tries.length).toBe(1);
});

test("three tries that break although the board answers: dropped with the reason; an outage doesn't count", async () => {
  let up = false;
  const w = world({ probe: () => up });
  const r = ended(steadyUpload(w.deps, open()));
  await flush();
  for (let i = 0; i < 5; i++) {
    w.tries.at(-1)!.cut();
    await w.pass(60_000);
    expect(w.tries.length).toBe(i + 1); // waits, asks nothing of the file
    w.set("up");
    await flush();
  }
  expect([w.tries.length, r()]).toEqual([6, "pending"]);
  up = true;
  for (let i = 0; i < 3; i++) { w.tries.at(-1)!.cut(); await w.pass(5000); }
  expect([w.tries.length, r()]).toEqual([8, "the connection broke off"]);
});

test("the board's own error counts as a try, its refusal ends it at once", async () => {
  const w = world();
  const r = ended(steadyUpload(w.deps, open()));
  await flush();
  for (let i = 0; i < 3; i++) { w.tries.at(-1)!.answer({ status: 500, body: { error: "disk full" } }); await w.pass(5000); }
  expect([w.tries.length, r()]).toEqual([3, "disk full"]);
  const v = world();
  const no = ended(steadyUpload(v.deps, open()));
  await flush();
  v.tries[0].answer({ status: 413, body: { error: "too large (max 25 MB)" } });
  await v.pass(5000);
  expect([v.tries.length, no()]).toEqual([1, "too large (max 25 MB)"]);
});

test("a page of something in between (a tunnel's 502, a hotel's sign-in) is no answer: it waits for the board itself", async () => {
  let there = false;
  const w = world({ there: () => there });
  const r = ended(steadyUpload(w.deps, open()));
  await flush();
  w.tries[0].answer({ status: 502, body: null });
  await w.pass(60_000);
  expect([w.tries.length, r()]).toEqual([1, "pending"]);
  there = true;
  await w.pass(6000);
  w.tries[1].answer({ status: 200, body: null });
  await w.pass(6000);
  w.tries[2].answer({});
  await flush();
  expect(r()).toBe("up");
});

test("an abort ends it while sending, while waiting for the line and while waiting for its place", async () => {
  const w = world({ probe: () => false });
  const stops = Array.from({ length: AT_ONCE + 2 }, () => new AbortController());
  const all = stops.map((s) => ended(steadyUpload(w.deps, s.signal)));
  await flush();
  expect(w.tries.length).toBe(AT_ONCE); // the others wait for a place, and their 20 s don't run
  stops[AT_ONCE].abort();
  stops[0].abort();
  await flush();
  expect([all[AT_ONCE](), all[0](), w.tries.length]).toEqual(["Aborted", "Aborted", AT_ONCE + 1]);
  w.tries[1].cut();
  await flush();
  stops[1].abort();
  await flush();
  expect(all[1]()).toBe("Aborted");
  for (const s of stops) s.abort();
  await flush();
  expect(all.map((r) => r())).toEqual(all.map(() => "Aborted"));
  // Every place is free again.
  const next = world();
  for (let i = 0; i < AT_ONCE; i++) steadyUpload(next.deps, open()).catch(() => {});
  await flush();
  expect(next.tries.length).toBe(AT_ONCE);
  for (const t of next.tries) t.answer({});
  await flush();
});

test("a shared ticket: ten files go up two at a time, and one its full line refused lines up again before it is dropped", async () => {
  const w = world({ arrived: () => "unknown" });
  const deps = { ...w.deps, atOnce: AT_ONCE_SHARED };
  const all = Array.from({ length: 10 }, () => ended(steadyUpload(deps, open())));
  for (let done = 0; done < 10; done++) {
    await w.pass(60_000);
    expect([w.tries.length, w.tries.filter((t) => t.signal.aborted).length]).toEqual([Math.min(10, done + 2), done]);
    w.tries[done].answer({});
  }
  await flush();
  expect([w.tries.length, ...all.map((r) => r())]).toEqual([10, ...all.map(() => "up")]);

  const full = { status: 429, body: { error: "other files are still coming in", line: true } };
  const v = world();
  const [late, never] = [ended(steadyUpload(v.deps, open())), ended(steadyUpload(v.deps, open()))];
  await flush();
  v.tries[0].answer(full);
  v.tries[1].answer(full);
  await v.pass(1000);
  v.tries[2].answer({});
  v.tries[3].answer(full);
  await v.pass(2000);
  v.tries[4].answer(full);
  await flush();
  expect([v.tries.length, late(), never()]).toEqual([5, "up", "other files are still coming in"]);
  // Another 429 is a refusal as before.
  const x = world();
  const no = ended(steadyUpload(x.deps, open()));
  await flush();
  x.tries[0].answer({ status: 429, body: { error: "too many tries" } });
  await flush();
  expect([x.tries.length, no()]).toEqual([1, "too many tries"]);
});
