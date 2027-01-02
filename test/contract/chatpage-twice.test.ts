/** The Chat page's chat takes a message once, a tapped answer only for the reply it stands under, and Stop only for the
 *  reply the user saw (contracts/api.md, "Chat page"). */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, startRoomDaemon } from "./huddle-bots";
import { Scripts, scriptDir } from "./runs";
import { asUser, asUserSession, MANY_USER_REQUESTS_MS } from "./user-browser";

const chat = `/api/chat-page/chats/${defaultId}`;
const WOKEN = "Woken by the board";
const CHANGED = "This question was answered or has changed. Your answer was not sent.";
const id = () => crypto.randomUUID();
/** The uuid of the reply in row `n`. */
const row = (n: number) => `${defaultId}-${n}-reply`;

function words({ entries }: { entries: any[] }): string[] {
  return entries.filter(e => e.kind === "user" || e.kind === "reply").map(e => e.kind === "user" ? `${e.queued ? "waits: " : ""}${e.text}` : e.incomplete ? "(cut)" : "(reply)");
}

async function start(env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "ck-contract-twice-"));
  const s = new Scripts(scriptDir(root));
  const plan = join(root, "plan.json"), gate = join(root, "gate");
  const plans = (...l: any[]) => writeFileSync(plan, JSON.stringify(l));
  /** A reply that waits for `go`. */
  const holds = (match: string, text?: string) => ({ match, text, calls: [{ method: "GET", path: "/api/profiles", waitFile: gate }] });
  plans();
  const d = await startRoomDaemon({
    env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", FAKE_PLAN_FILE: plan, FAKE_CALL_OUT: join(root, "out.jsonl"), CKANBAN_TICK_MS: "200", CKANBAN_CHAT_WAKE_MS: "2000", ...env },
    before({ home, project }) {
      const path = join(project, "one");
      mkdirSync(path, { recursive: true });
      mkdirSync(join(home, "profiles/one"), { recursive: true });
      writeFileSync(join(home, "profiles/one/profile.json"), JSON.stringify({ name: "ONE", slug: "one", path, workspace: "folder", createdAt: "2026-09-01T08:00:00.000Z" }));
      mkdirSync(join(home, "chat-page"));
      writeFileSync(join(home, "chat-page/settings.json"), JSON.stringify({ on: true, home: "one" }));
    },
  });
  const read = async () => (await asUser(d.url, "GET", chat)).data;
  const post = (body: any) => asUser(d.url, "POST", `${chat}/messages`, body);
  const send = async (text: string, more: object = {}) => {
    const r = await post({ text, typed: true, ...more });
    expect(r.status, r.text).toBe(202);
    return r.data;
  };
  const tap = (text: string, answers: unknown, more: object = {}) => post({ text, typed: false, answers, ...more });
  const said = async () => words(await read());
  const asked = (w: string) => readJsonl(d.env.FAKE_ARGS_FILE).filter((x: any) => !x.side && x.prompt?.startsWith(w)).length;
  const wakes = () => readJsonl(d.env.FAKE_ARGS_FILE).filter((x: any) => x.prompt?.includes(WOKEN)).length;
  const file = join(d.home, `profiles/one/chats/home${defaultId}.json`);
  const idle = (afterStop = false) => until(async () => {
    // Each read starts a browser process. Wait locally while the question is pending,
    // except after Stop, which keeps the question for Try again.
    if (!afterStop && JSON.parse(readFileSync(file, "utf8")).homePending) return false;
    const c = (await read()).chat;
    return c && !c.running && !c.waiting;
  }, 30_000, "the reply");
  const stop = async (reply?: string) => (await asUser(d.url, "POST", `${chat}/stop`, reply ? { reply } : {})).data;
  return {
    d, plans, holds, read, post, send, tap, said, asked, wakes, idle, stop,
    go: () => writeFileSync(gate, ""),
    running: async () => (await read()).chat.reply as string | undefined,
    restart: async () => { d.kill(); await d.exited(); await d.respawn(); },
    idsFile: join(d.home, `profiles/one/chats/home${defaultId}.sent-ids.json`),
    /** A reply in which a ticket is made; it ends, and the teammate is woken. */
    async bake(wake: any) {
      const cakes = s.gate("cakes");
      const body = { title: "Cakes", body: s.set("cakes", [{ status: "done", summary: "Baked.", text: "Baked.", waitFile: cakes.file }]), status: "ready", mode: "auto" };
      plans({ match: "Please bake", calls: [{ method: "POST", path: "/api/profiles/one/tickets", body }] }, wake);
      await send("Please bake");
      await until(async () => s.runs("cakes").length === 1, 30_000, "the ticket");
      await idle();
      cakes.release();
      await until(() => wakes() === 1, 40_000, "the wake");
    },
  };
}
type Page = Awaited<ReturnType<typeof start>>;
const on = (name: string, run: (p: Page) => Promise<void>) => test(name, async () => {
  const p = await start();
  try { await run(p); } finally { await p.d.stop(); }
}, MANY_USER_REQUESTS_MS);

on("the same message twice, also in the same moment, while it waits in line and after a restart, goes in once", async (p) => {
  const one = id(), two = id();
  p.plans(p.holds("Order flour"));
  const both = await Promise.all([p.send("Order flour", { requestId: one }), p.send("Order flour", { requestId: one })]);
  expect(both.filter((r) => r.sentBefore)).toHaveLength(1);
  // It carries the chat as it is, so the page knows the answer is the board's own.
  expect(both.every((r) => r.id === `home${defaultId}`)).toBe(true);
  expect((await p.send("And sugar", { requestId: two })).sentBefore).toBeUndefined();
  expect((await p.send("And sugar", { requestId: two })).sentBefore).toBeString();
  expect(await p.said()).toEqual(["Order flour", "waits: And sugar"]);
  p.go();
  await p.idle();
  await p.restart();
  for (const [text, requestId] of [["Order flour", one], ["And sugar", two]]) expect((await p.send(text!, { requestId })).sentBefore).toBeString();
  expect(await p.said()).toEqual(["Order flour", "(reply)", "And sugar", "(reply)"]);
  // The same words as a new message are a new message; without an id nothing is remembered, as before.
  await p.send("Order flour", { requestId: id() });
  await p.idle();
  await p.send("Order flour");
  await p.idle();
  expect((await p.said()).filter((x) => x === "Order flour")).toHaveLength(3);
  // The file of ids is no teammate's chat.
  expect((await asUser(p.d.url, "GET", "/api/chat-page")).data.chats).toHaveLength(1);
});

on("refused by a sign-out, the message's id stays free, for a typed one and a tapped one", async (p) => {
  await p.send("Shall I order?");
  await p.idle();
  const signedIn = async (yes: boolean) => {
    writeFileSync(join(p.d.env.CLAUDE_CONFIG_DIR!, ".fake-auth"), yes ? "ok" : "out");
    await asUser(p.d.url, "POST", "/api/providers/refresh");
    expect((await asUser(p.d.url, "GET", "/api/claude-signin")).data.status.loggedIn).toBe(yes);
  };
  await signedIn(false);
  const tapped = id(), typed = id();
  for (const r of [await p.tap("Yes, order", row(1), { requestId: tapped }), await p.post({ text: "And eggs", typed: true, requestId: typed })]) {
    expect([r.status, r.data.accountBlock.code]).toEqual([202, "account-signed-out"]);
    // The board's own time: the page asks whether the sign-in is newer.
    expect(Date.parse(r.data.accountBlock.at)).toBeGreaterThan(0);
  }
  await signedIn(true);
  expect((await p.tap("Yes, order", row(1), { requestId: tapped })).data.sentBefore).toBeUndefined();
  await p.idle();
  expect((await p.send("And eggs", { requestId: typed })).sentBefore).toBeUndefined();
  await p.idle();
  expect(await p.said()).toEqual(["Shall I order?", "(reply)", "Yes, order", "(reply)", "And eggs", "(reply)"]);
});

on("a tapped answer is refused once the user wrote anything newer; typed words always go in", async (p) => {
  await p.send("May I delete the old photos?");
  await p.idle();
  // Check each refusal and the chat before and after it over one browser connection.
  const refused = async (answers: unknown[], more: object = {}) => {
    const read = { method: "GET", path: chat };
    const rows = await asUserSession(p.d.url, [read, ...answers.flatMap(answer => [
      { method: "POST", path: `${chat}/messages`, body: { text: "Yes, delete them", typed: false, answers: answer, ...more } },
      read,
    ])]);
    answers.forEach((answer, i) => {
      const r = rows[2 * i + 1]!;
      expect([r.status, r.data.error], JSON.stringify(answer)).toEqual([409, CHANGED]);
      expect(words(rows[2 * i + 2]!.data)).toEqual(words(rows[2 * i]!.data));
    });
  };
  // Not a reply of this chat.
  await refused([row(0), row(2), `${defaultId}-1-user`, `${"b".repeat(32)}-1-reply`, "1", "", 1, {}, `${defaultId}-01-reply`, `${defaultId}-+1-reply`]);
  p.plans(p.holds("No"));
  await p.send("No");
  const late = id();
  // His "No" is being answered, then a message of his waits, then it is answered: refused each time, also after a restart.
  await refused([row(1)], { requestId: late });
  await p.send("Keep them all");
  await refused([row(1)], { requestId: late });
  p.go();
  await p.idle();
  await refused([row(1)], { requestId: late });
  await p.restart();
  await refused([row(1)], { requestId: late });
  await refused([row(2)]);
  // The newest reply can be answered, and words without a reply's name go in as ever.
  expect((await p.tap("Yes, thanks", row(3), { requestId: id() })).status).toBe(202);
  await p.idle();
  await p.send("Yes, delete them");
  await p.idle();
  expect((await p.said()).filter((x) => x === "Yes, delete them")).toHaveLength(1);
  // An older page names no reply: as before.
  expect((await p.post({ text: "Later", typed: false })).status).toBe(202);
  await p.idle();
});

on("two taps in the same moment: the first goes in, the second is refused; its own repeat was sent before", async (p) => {
  await p.send("Blue or red?");
  await p.idle();
  p.plans(p.holds("Blue"), p.holds("Red"));
  const [a, b] = [id(), id()];
  const both = await Promise.all([p.tap("Blue", row(1), { requestId: a }), p.tap("Red", row(1), { requestId: b })]);
  expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
  const [text, went] = both[0]!.status === 202 ? ["Blue", a] : ["Red", b];
  const again = async () => (await p.tap(text!, row(1), { requestId: went })).data;
  expect((await again()).sentBefore).toBeString();
  p.go();
  await p.idle();
  await p.restart();
  expect((await again()).sentBefore).toBeString();
  // The same tap twice at once (a Retry while the first is still going in): once, and never "already answered".
  const last1 = Math.max(...(await p.read()).entries.map((e: any) => Number(e.uuid.split("-")[1])));
  const c = id();
  p.plans();
  const same = await Promise.all([p.tap("Thanks", row(last1), { requestId: c }), p.tap("Thanks", row(last1), { requestId: c })]);
  expect([same.map((r) => r.status), same.filter((r) => r.data.sentBefore).length]).toEqual([[202, 202], 1]);
  await p.idle();
  // Two typed ones both go in.
  p.plans();
  await Promise.all([p.send("One", { requestId: id() }), p.send("Two", { requestId: id() })]);
  await p.idle();
  expect((await p.said()).filter((x) => !x.startsWith("(")).slice(3).sort()).toEqual(["One", "Two"]);
  // Killed after it went in and before its id was kept: the tap is refused, not done twice.
  await p.send("Shall I go on?");
  await p.idle();
  const last = Math.max(...(await p.read()).entries.map((e: any) => Number(e.uuid.split("-")[1])));
  const kept = id();
  expect((await p.tap("Go on", row(last), { requestId: kept })).status).toBe(202);
  await p.idle();
  rmSync(p.idsFile);
  expect((await p.tap("Go on", row(last), { requestId: kept })).data.error).toBe(CHANGED);
});

on("the board's news and what the teammate said by itself don't settle a question", async (p) => {
  await p.bake({ match: WOKEN, text: "The cakes are ready." });
  await until(async () => (await p.said()).length === 3, 20_000, "what it said");
  const { entries } = await p.read();
  expect(entries.some((e: any) => e.kind === "news")).toBe(true);
  expect((await p.tap("Yes, send them", row(1), { requestId: id() })).status).toBe(202);
  await p.idle();
  expect(await p.said()).toEqual(["Please bake", "(reply)", "(reply)", "Yes, send them", "(reply)"]);
});

on("a late answer is refused when the teammate asked something newer by itself", async (p) => {
  await p.bake({ match: WOKEN, text: "The cakes are ready. Shall I delete the 14 old photos?" });
  await until(async () => (await p.said()).length === 3, 20_000, "what it asked");
  const late = await p.tap("Yes", row(1), { requestId: id() });
  expect([late.status, late.data.error]).toEqual([409, CHANGED]);
  const newest = (await p.read()).entries.findLast((e: any) => e.kind === "reply").uuid;
  expect((await p.tap("Yes, delete them", newest, { requestId: id() })).status).toBe(202);
  await p.idle();
});

on("Stop with the id of the reply before leaves the new one alone", async (p) => {
  p.plans(p.holds("First"), p.holds("Second"), { match: "Third" });
  await p.send("First");
  const first = await until(p.running, 15_000, "the first reply");
  await p.send("Second");
  expect(await p.stop(first)).toEqual({ ok: true, stopped: true });
  const second = await until(async () => { const r = await p.running(); return r && r !== first ? r : null; }, 15_000, "the second reply");
  expect(await p.stop(first)).toEqual({ ok: true, stopped: false });
  await until(() => p.asked("Second") === 1, 15_000, "the second at work");
  await Bun.sleep(1000);
  expect(await p.running()).toBe(second);
  // By its own name it stops, and with nothing running there is nothing to stop.
  expect(await p.stop(second)).toEqual({ ok: true, stopped: true });
  await p.idle(true);
  expect(await p.stop(second)).toEqual({ ok: true, stopped: false });
  expect(await p.said()).toEqual(["First", "(cut)", "Second", "(cut)"]);
  // An older page names none.
  p.plans(p.holds("Fourth"));
  await p.send("Fourth");
  await until(p.running, 15_000, "the fourth reply");
  expect((await p.stop()).ok).toBe(true);
  await p.idle(true);
  expect((await p.said()).at(-1)).toBe("(cut)");
});

on("Stop with the id of the board's own reply stops the message or Try again it made way for", async (p) => {
  p.plans(p.holds("Order one box"));
  await p.send("Order one box");
  await until(() => p.asked("Order one box") === 1, 15_000, "the question");
  await p.stop();
  await p.idle(true);
  // The cut-off question gets its own row, so it is asked again below as the last one.
  await p.bake(p.holds(WOKEN, "NO_MESSAGE"));
  p.plans(p.holds("Bake a cake"), p.holds(WOKEN, "NO_MESSAGE"));
  const wake = await until(p.running, 15_000, "the wake's reply");
  // Hold the same reply across the board's next one-second check of the news.
  const started = performance.now();
  await until(async () => {
    expect(await p.running()).toBe(wake);
    return performance.now() - started > 2000;
  }, 15_000, "the wake still at work across a board check");
  await p.send("Bake a cake");
  const own = await until(async () => { const r = await p.running(); return r && r !== wake ? r : null; }, 15_000, "his reply");
  expect(own).not.toBe(wake);
  expect(await p.stop(wake)).toEqual({ ok: true, stopped: true });
  // The news wake it again once it is quiet: Try again makes that one give way too.
  const next = await until(async () => { const r = await p.running(); return r && r !== own ? r : null; }, 30_000, "the next wake");
  const cut = (await p.read()).entries.findLast((e: any) => e.retry);
  expect((await p.post({ retry: cut.retry })).status).toBe(202);
  await until(async () => { const r = await p.running(); return r && r !== next; }, 15_000, "the question again");
  expect(await p.stop(next)).toEqual({ ok: true, stopped: true });
  await until(async () => (await p.running()) === undefined || p.wakes() > 2, 15_000, "stopped");
  await Bun.sleep(1500);
  expect(JSON.parse(readFileSync(join(p.d.home, `profiles/one/chats/home${defaultId}.json`), "utf8")).homeRetryNext).toBeUndefined();
  expect((await p.said()).slice(-2)).toEqual(["Bake a cake", "(cut)"]);
});
