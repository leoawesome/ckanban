/** /clear on the Chat page while something is on its way: it waits its turn, and drops nothing (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { chat, type Fresh, freshKit } from "./fresh-chat";
import { MANY_USER_REQUESTS_MS } from "./user-browser";

let f: Fresh;
beforeAll(async () => { f = await freshKit("fresh-waits"); }, 90_000);
afterAll(() => f?.k.stop(), 30_000);
const tail = async (n: number) => (await f.says()).slice(-n);

test("it waits behind the reply and the messages sent before it, also over a restart", async () => {
  const g = f.gate();
  f.plans({ match: "First", calls: g.calls, text: "One." }, { match: "Second", text: "Two." }, { match: "Third", text: "Three." });
  await f.send("First Zorblat");
  await until(() => f.runs().length === 1, 15_000, "the first turn");
  await f.send("Second");
  expect(await f.fresh()).toMatchObject({ done: "waits" });
  expect(await f.fresh()).toEqual({ done: "nothing" });
  await f.send("Third");
  expect(await f.says()).toEqual(["user: First Zorblat", "user waits: Second", "fresh waits", "user waits: Third"]);
  expect((await f.user("GET", "/api/chat-page")).data.chats[0].last).toMatchObject({ from: "you", text: "Third" });
  f.k.d.kill();
  await f.k.d.exited();
  g.open();
  await f.k.d.respawn();
  await f.idle();
  expect(await f.says()).toEqual(["user: First Zorblat", "reply: One.", "user: Second", "reply: Two.", "fresh", "user: Third", "reply: Three."]);
  const third = f.runs().at(-1).prompt;
  expect(third.startsWith("Third")).toBe(true);
  for (const old of ["Zorblat", "Second", "One.", "Two."]) expect(third).not.toContain(old);
  // Its line was there before a newer message: no Undo any more.
  expect((await f.view()).entries.find((e: any) => e.kind === "fresh").undo).toBe(false);
}, MANY_USER_REQUESTS_MS);

test("a message held by a usage limit is answered first", async () => {
  f.plans();
  writeFileSync(join(f.k.d.env.CLAUDE_CONFIG_DIR!, ".fake-limit"), String(Math.floor(Date.now() / 1000) + 6));
  await f.send("At the limit");
  await until(() => f.file().accountBlock, 15_000, "the limit");
  expect(await f.fresh()).toMatchObject({ done: "waits" });
  expect(f.file().homePending.user).toBe("At the limit");
  await until(async () => (await tail(1))[0] === "fresh", 30_000, "the line");
  expect((await tail(3)).map((t) => t.split(":")[0])).toEqual(["user", "reply", "fresh"]);
}, MANY_USER_REQUESTS_MS);

test("a visit on its way goes on, and its answer stands below the line; an answer to tap from above it is refused", async () => {
  const g = f.gate();
  f.plans(
    { match: "Look up the sales", calls: g.calls, text: "52 euro today." },
    { match: "Back from your visits", text: "The shop earned 52 euro." },
    { match: "How much", calls: [{ method: "POST", path: `${chat}/trips`, body: { board: "two", ask: "Look up the sales" } } as any], text: "I'm looking. Shall I?" },
  );
  await f.send("How much Quuxly today?");
  const v = await until(async () => { const v = await f.view(); return !v.chat.running && v.trips.length && v; }, 20_000, "the visit");
  const reply = v.entries.findLast((e: any) => e.kind === "reply").uuid;
  expect(await f.fresh()).toMatchObject({ done: "now" });
  expect((await f.user("POST", `${chat}/messages`, { text: "Yes", answers: reply })).status).toBe(409);
  expect((await f.view()).trips).toHaveLength(1);
  g.open();
  await f.idle("the answer");
  expect(await tail(3)).toEqual(["reply: I'm looking. Shall I?", "fresh", "reply: The shop earned 52 euro."]);
  // The board's own reply is no message of the user: Undo still works, and the old conversation hears of it.
  const old = f.runs().find((x) => x.prompt.startsWith("How much Quuxly"));
  const line = (await f.view()).entries.findLast((e: any) => e.kind === "fresh");
  expect(line.undo).toBe(true);
  expect((await f.undo(line.id)).status).toBe(200);
  f.plans();
  await f.send("And tomorrow?");
  await f.idle();
  const now = f.runs().at(-1);
  expect(now.args.join(" ")).toContain(f.file().sessionId);
  expect(old.args.join(" ")).toContain(f.file().sessionId);
  expect(now.prompt).toContain("The shop earned 52 euro.");
}, MANY_USER_REQUESTS_MS);

test("visits from before the line are named to the new conversation without the user's words then, a stopped one not at all", async () => {
  const g = f.gate();
  const visit = (match: string) => ({ match, calls: [{ method: "POST", path: `${chat}/trips`, body: { board: "two", ask: "Look it up" } } as any], text: "Looking." });
  f.plans({ match: "Look it up", calls: g.calls, text: "Found." }, visit("Where is Snorvik"), visit("Who is Plimbo"));
  const out = async (n: number) => until(async () => { const v = await f.view(); return !v.chat.running && v.trips.length === n && v.trips; }, 20_000, `${n} visits`);
  await f.send("Who is Plimbo?");
  const [away] = await out(1);
  await f.send("Where is Snorvik?");
  const stopped = (await out(2)).find((t: any) => t.chat !== away.chat);
  await f.user("POST", `${chat}/trips/${stopped.board}/${stopped.chat}/stop`, {});
  await out(1);
  await f.fresh();
  await f.send("Good morning");
  const run = await until(() => f.runs().find((x) => x.prompt.startsWith("Good morning")), 20_000, "the new conversation");
  expect(run.prompt).toContain(away.chat);
  expect(run.prompt).not.toMatch(/Snorvik|Plimbo/);
  expect(run.prompt).not.toContain(stopped.chat);
  // The answer quotes the user's words again: it must not start another visit.
  f.plans();
  g.open();
  await f.idle("the visit's answer");
}, MANY_USER_REQUESTS_MS);

test("a Retry that came too late leaves nothing behind that sends /clear to the teammate", async () => {
  f.plans();
  await f.send("One more");
  await f.idle();
  f.save({ homeRetryNext: true });
  expect(await f.fresh()).toMatchObject({ done: "now" });
  expect((await tail(1))[0]).toBe("fresh");
  expect(f.runs().some((x) => x.prompt.startsWith("/clear"))).toBe(false);
}, MANY_USER_REQUESTS_MS);

test("a stop while it waits: it still comes, and the cut-off question stays above the line with its Try again", async () => {
  const g = f.gate();
  f.plans({ match: "Never", calls: g.calls });
  const n = f.runs().length;
  await f.send("Never answered");
  await until(() => f.runs().length > n, 15_000, "the turn");
  await f.fresh();
  await f.user("POST", `${chat}/stop`, {});
  await until(async () => (await tail(1))[0] === "fresh", 15_000, "the line");
  g.open();
  expect((await tail(3))).toEqual(["user: Never answered", "reply cut", "fresh"]);
  expect((await f.view()).chat.error ?? null).toBeNull();
  f.plans({ match: "Next", text: "Fine." });
  await f.send("Next");
  await f.idle();
  expect(await tail(4)).toEqual(["reply cut", "fresh", "user: Next", "reply: Fine."]);
  expect(f.runs().at(-1).prompt).not.toContain("Never answered");
}, MANY_USER_REQUESTS_MS);

test("/clear sent as a message is the same thing", async () => {
  const n = f.runs().length;
  expect((await f.user("POST", `${chat}/messages`, { text: " /clear ", typed: true })).status).toBe(202);
  expect(await tail(1)).toEqual(["fresh"]);
  expect(f.runs().length).toBe(n);
}, MANY_USER_REQUESTS_MS);
