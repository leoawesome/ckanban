/** A teammate with a home board: its chat on the Chat page works there without a visit, keeps every message, and nothing else of it changes (contracts/api.md, "Chat page": home board). */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, fixtureBot } from "./huddle-bots";
import { type Mcp, startMcp } from "./mcp";
import { type Kit, start } from "./others-chat";
import { asUser } from "./user-browser";

type Plan = { match: string; text?: string; calls?: { method: string; path: string; body?: unknown; waitFile?: string }[] };
const BACK = "Back from your visits";
let k: Kit, dir: string, bot: string, chat: string, n = 0;
const gates: (() => void)[] = [];
/** Every message sent and every reply that must stand there, in order: checked after each test. */
const said: string[] = [];
const user = (m: string, p: string, b?: unknown) => asUser(k.d.url, m, p, b);
const bare = (t: string | null) => t?.replace(/^Work complete\.\n/, "").replace(/\nCKANBAN_RESULT[^]*$/, "") ?? null;
const view = async () => (await user("GET", chat)).data;
const texts = async () => (await view()).entries.filter((e: any) => e.kind === "user" || e.kind === "reply").map((e: any) => `${e.kind}: ${bare(e.text)}`);
const argv = (): any[] => (existsSync(k.d.env.FAKE_ARGS_FILE!) ? readJsonl(k.d.env.FAKE_ARGS_FILE!) : []).filter((x: any) => !x.side);
const runs = (words: string) => argv().filter((x) => x.prompt?.startsWith(words));
const gate = () => { const file = join(dir, `gate${++n}`); const open = () => writeFileSync(file, ""); gates.push(open); return { file, open }; };
const wait = (file: string) => [{ method: "GET", path: "/api/profiles", waitFile: file }];
const go = (board: string, ask: string) => ({ method: "POST", path: `${chat}/trips`, body: { board, ask } });
const plans = (...l: Plan[]) => { writeFileSync(`${k.plan}.new`, JSON.stringify(l)); renameSync(`${k.plan}.new`, k.plan); };
const home = async (board: string | null) => {
  const r = await user("POST", `/api/profiles/one/bot-homes/${bot}/home`, { homeBoard: board });
  expect(r.status, r.text).toBe(200);
  return r.data.homeBoard;
};
const send = async (text: string) => { expect((await user("POST", `${chat}/messages`, { text, typed: true })).status).toBe(202); said.push(`user: ${text}`); };
const free = () => until(async () => { const v = await view(); return !v.chat.running && !v.trips.length && v; }, 40_000, "the reply");
/** One message with one reply: the run that answered it. */
const ask = async (text: string, reply: string, calls: Plan["calls"] = []) => {
  plans({ match: text, text: reply, calls });
  await send(text);
  await until(async () => (await texts()).includes(`reply: ${reply}`), 30_000, reply);
  await free();
  said.push(`reply: ${reply}`);
  expect(runs(text)).toHaveLength(1);
  return runs(text)[0];
};
const row = async (id = bot) => (await user("GET", "/api/chat-page")).data.chats.find((c: any) => c.bot === id);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ck-contract-home-board-"));
  k = await start("home-board", (h) => {
    for (const [slug, name] of [["two", "Flower shop"], ["three", "Bakery"]]) {
      mkdirSync(join(h, "profiles", slug), { recursive: true });
      mkdirSync(join(dir, slug));
      writeFileSync(join(h, "profiles", slug, "profile.json"), JSON.stringify({ name, slug, path: join(dir, slug), workspace: "folder", createdAt: "2026-09-03T08:00:00.000Z" }));
    }
  }, { FAKE_ENV_KEYS: "CKANBAN_TEAM_TOKEN,CKANBAN_QUICK_CHAT,CKANBAN_CHAT_BOARD,CKANBAN_TICKET,SHOP_KEY,MAIN_KEY" });
  bot = fixtureBot(k.d, "rosa", { provider: "claude" });
  chat = `/api/chat-page/chats/${bot}`;
  for (const [board, envName] of [["one", "MAIN_KEY"], ["two", "SHOP_KEY"]]) {
    const r = await user("POST", "/api/passes", { name: envName, envName, kind: "key", secret: `value-of-${envName}`, board });
    expect(r.status, r.text).toBe(201);
  }
}, 90_000);
afterEach(async () => {
  for (const open of gates.splice(0)) open();
  // Whatever the home did: every message in order and once each.
  expect(await texts()).toEqual(said);
}, 30_000);
afterAll(async () => { await k?.stop(); rmSync(dir, { recursive: true, force: true }); }, 30_000);

test("without a home it works on the chats' own board, as always", async () => {
  expect((await row()).homeBoard).toBeNull();
  const run = await ask("Is the door blue?", "Yes, blue.");
  expect(run.cwd).toEndWith("/one");
  expect(run.prompt).not.toContain("Your home board");
  expect([run.env.MAIN_KEY, run.env.SHOP_KEY ?? null, run.env.CKANBAN_CHAT_BOARD ?? null]).toEqual(["value-of-MAIN_KEY", null, null]);
}, 60_000);

test("with a home the next message works there at once: its folder, its keys, one reply, no visit", async () => {
  expect(await home("two")).toEqual({ slug: "two", name: "Flower shop" });
  expect((await row()).homeBoard).toEqual({ slug: "two", name: "Flower shop" });
  expect((await row(defaultId)).homeBoard).toBeNull();
  const run = await ask("How many roses?", "Twelve.");
  expect(run.cwd).toEndWith("/two");
  expect([run.env.SHOP_KEY, run.env.MAIN_KEY ?? null]).toEqual(["value-of-SHOP_KEY", null]);
  // Saved where it always was, so its earlier messages, tickets and reminders stay its own.
  expect([run.env.CKANBAN_QUICK_CHAT, run.env.CKANBAN_CHAT_BOARD]).toEqual([`one/home${bot}`, "two"]);
  expect(run.prompt).toContain('Your home board is "Flower shop" (slug: two)');
  // A new session there, which knows what was said.
  expect(run.args).toContain("--session-id");
  expect(run.prompt).toContain("Is the door blue?");
  expect((await view()).entries.at(-1).visited).toBeUndefined();
  const next = await ask("And tulips?", "Thirty.");
  expect(next.cwd).toEndWith("/two");
  expect(next.args).toContain("--resume");
}, 90_000);

test("another board gets a visit, the answer comes in the same chat, and the next message is at home again", async () => {
  plans({ match: "Count the rolls", text: "40 rolls." }, { match: BACK, text: "The bakery has 40 rolls." }, { match: "And in the bakery?", calls: [go("two", "Look here"), go("three", "Count the rolls")], text: "Looking in the bakery." });
  await send("And in the bakery?");
  await until(async () => (await texts()).at(-1) === "reply: The bakery has 40 rolls.", 40_000, "the answer");
  const v = await free();
  said.push("reply: Looking in the bakery.", "reply: The bakery has 40 rolls.");
  // Its own board is no visit: it is there already.
  expect(v.entries.at(-1).visited.map((x: any) => x.board)).toEqual(["three"]);
  expect(runs("Look here")).toEqual([]);
  expect(runs("Count the rolls")[0].cwd).toEndWith("/three");
  expect(argv().findLast((x) => x.prompt?.includes(BACK)).cwd).toEndWith("/two");
  expect((await ask("Any lilies?", "Five.")).cwd).toEndWith("/two");
}, 120_000);

test("tagged in a ticket on another board it starts right there, in one reply and without a visit", async () => {
  const id = await k.make("three", "Cake sign", [{ status: "done", summary: "Painted.", text: "Painted." }]);
  await until(async () => (await k.d.api("GET", `/api/profiles/three/tickets/${id}`)).data.status !== "in_progress" && !(await k.d.api("GET", `/api/profiles/three/tickets/${id}`)).data.running, 30_000, "the ticket's run");
  const r = await k.d.api("POST", `/api/profiles/three/tickets/${id}/chat`, { text: "@rosa is the sign straight?" });
  expect(r.status, r.text).toBe(202);
  const turn = await until(async () => (await k.d.api("GET", `/api/profiles/three/tickets/${id}/guests`)).data.turns.find((t: any) => t.id === r.data.guestTurn && t.status === "done"), 40_000, "the answer");
  expect(turn.text).toBe("@rosa is the sign straight?");
  const mine = argv().filter((x) => x.env?.CKANBAN_TICKET === `three/${id}` && x.prompt?.includes("is the sign straight?"));
  expect(mine).toHaveLength(1);
  expect(mine[0].cwd).toEndWith("/three");
  expect(mine[0].prompt).not.toContain("Your home board");
  expect((await view()).trips).toEqual([]);
}, 120_000);

test("a change while it replies cuts nothing off: that reply is the old home's, the next one the new home's", async () => {
  const g = gate();
  // The new session begins with the recent messages: the newest words are matched first.
  plans({ match: "Where now?", text: "In the bakery." }, { match: "Take your time", calls: wait(g.file), text: "Done slowly." });
  await send("Take your time");
  const run = await until(() => runs("Take your time")[0], 20_000, "the reply to begin");
  expect(await home("three")).toEqual({ slug: "three", name: "Bakery" });
  await send("Where now?");
  g.open();
  await until(async () => (await texts()).at(-1) === "reply: In the bakery.", 30_000, "both replies");
  await free();
  said.splice(-1, 0, "reply: Done slowly.");
  said.push("reply: In the bakery.");
  expect([run.cwd.split("/").at(-1), runs("Where now?")[0].cwd.split("/").at(-1)]).toEqual(["two", "three"]);
}, 90_000);

test("taken away while a visit is out: its answer still comes, once, and the chat works where it did before", async () => {
  const g = gate();
  plans({ match: "Weigh the seeds", calls: wait(g.file), text: "Two kilos." }, { match: BACK, text: "Two kilos of seeds." }, { match: "How heavy?", calls: [go("two", "Weigh the seeds")], text: "Weighing." });
  await send("How heavy?");
  await until(() => runs("Weigh the seeds")[0], 20_000, "the visit");
  await until(async () => !(await view()).chat.running, 10_000, "the reply");
  expect(await home(null)).toBeNull();
  g.open();
  await until(async () => (await texts()).at(-1) === "reply: Two kilos of seeds.", 30_000, "the answer");
  await free();
  said.push("reply: Weighing.", "reply: Two kilos of seeds.");
  expect(argv().findLast((x) => x.prompt?.includes(BACK)).cwd).toEndWith("/one");
  const run = await ask("Back again?", "Back.");
  expect([run.cwd.split("/").at(-1), run.env.CKANBAN_CHAT_BOARD ?? null]).toEqual(["one", null]);
}, 120_000);

test("its tools mean its home, and its reminders and older messages stay with the chat", async () => {
  await home("two");
  const g = gate();
  plans({ match: "Look at the tools", calls: wait(g.file), text: "Looked." });
  await send("Look at the tools");
  const run = await until(() => runs("Look at the tools")[0], 20_000, "the reply to begin");
  const mcp: Mcp = await startMcp(k.d, { env: { CKANBAN_QUICK_CHAT: run.env.CKANBAN_QUICK_CHAT, CKANBAN_CHAT_BOARD: run.env.CKANBAN_CHAT_BOARD, CKANBAN_TEAM_TOKEN: run.env.CKANBAN_TEAM_TOKEN } });
  try {
    expect((await mcp.call("create_ticket", { title: "Order soil", body: "Ten bags.", status: "backlog" })).isError).toBe(false);
    expect((await k.d.api("GET", "/api/profiles/two/tickets")).data.map((t: any) => t.title)).toContain("Order soil");
    const made = (await mcp.call("schedule_job", { at: "2099-01-02 17:00", action: { kind: "reminder", text: "Water the roses" } })).text;
    const id = made.match(/Reminder (\S+)/)![1];
    expect((await k.d.api("GET", "/api/profiles/one/jobs")).data.map((j: any) => j.id)).toContain(id);
    expect((await mcp.call("list_jobs")).text).toContain("Water the roses");
    expect((await mcp.call("cancel_job", { id })).text).toContain("[cancelled]");
    expect((await mcp.call("search_chat", { query: "door blue" })).text).toContain("Is the door blue?");
    expect((await mcp.call("go_to_board", { board: "Flower shop", ask: "Look" })).text).toContain("it is your home board");
    // A file of its home, as of any board its chat worked on.
    writeFileSync(join(dir, "two", "roses.txt"), "12");
    expect((await mcp.call("send_file", { path: join(dir, "two", "roses.txt") })).isError).toBe(false);
  } finally { await mcp.close(); }
  g.open();
  await free();
  said.push("reply: Looked.");
}, 120_000);

test("an AI sets, changes, lists and clears it, by slug or name, and an unknown board changes nothing", async () => {
  const mcp = await startMcp(k.d);
  const of = async (handle: string) => JSON.parse((await mcp.call("list_bots", { profile: "one" })).text).bots.find((b: any) => b.handle === handle);
  const edit = async (homeBoard: unknown) => {
    const list = JSON.parse((await mcp.call("manage_teammate", { action: "list", profile: "one" })).text);
    return mcp.call("manage_teammate", { action: "edit", profile: "one", scope: "global", name: bot, revision: list.coreRevision, settings: { homeBoard } });
  };
  try {
    expect((await of("rosa")).homeBoard).toEqual({ slug: "two", name: "Flower shop" });
    expect((await edit("bakery")).isError).toBe(false);
    expect((await of("rosa")).homeBoard).toEqual({ slug: "three", name: "Bakery" });
    const no = await edit("nowhere");
    expect([no.isError, no.text.includes("nowhere")]).toEqual([true, true]);
    expect((await of("rosa")).homeBoard.slug).toBe("three");
    expect((await user("POST", `/api/profiles/one/bot-homes/${bot}/home`, { homeBoard: "nowhere" })).status).toBe(400);
    expect((await mcp.call("create_teammate", { profile: "one", name: "moss", provider: "claude", scope: "global", homeBoard: "two" })).isError).toBe(false);
    expect((await of("moss")).homeBoard).toEqual({ slug: "two", name: "Flower shop" });
    // Its other settings change without touching the home.
    const list = JSON.parse((await mcp.call("manage_teammate", { action: "list", profile: "one" })).text);
    await mcp.call("manage_teammate", { action: "edit", profile: "one", scope: "global", name: bot, revision: list.coreRevision, settings: { does: "Looks after the shop" } });
    expect(await of("rosa")).toMatchObject({ does: "Looks after the shop", homeBoard: { slug: "three" } });
  } finally { await mcp.close(); }
}, 90_000);

test("a restart in the middle: the reply goes on at the home it began on, the next one at the new home", async () => {
  await home("two");
  const g = gate();
  plans({ match: "After that?", text: "Now the bakery." }, { match: "Water them", calls: wait(g.file), text: "Watered." });
  await send("Water them");
  await until(() => runs("Water them")[0], 20_000, "the reply to begin");
  await home("three");
  k.d.kill();
  await k.d.exited();
  g.open();
  await k.d.respawn();
  await until(async () => (await texts()).at(-1) === "reply: Watered.", 30_000, "the reply to end");
  await free();
  said.push("reply: Watered.");
  expect(runs("Water them").map((x) => x.cwd.split("/").at(-1))).toEqual(["two", "two"]);
  expect((await ask("After that?", "Now the bakery.")).cwd).toEndWith("/three");
}, 90_000);

test("a deleted home leaves the chat whole, on the chats' own board, also after a board of that name comes back", async () => {
  await home("three");
  const g = gate();
  plans({ match: "Bake something", calls: wait(g.file), text: "Baked." });
  await send("Bake something");
  await until(() => runs("Bake something")[0], 20_000, "the reply to begin");
  expect((await user("GET", "/api/profiles/three/working")).data.working).toMatchObject([{ kind: "quickChat", board: "one", id: `home${bot}`, worksOn: "three" }]);
  expect((await user("DELETE", "/api/profiles/three")).status).toBe(409);
  expect((await user("DELETE", "/api/profiles/three?force=1")).status).toBe(204);
  await free();
  said.push("reply: null");
  expect((await row()).homeBoard).toBeNull();
  expect((await ask("Still there?", "Still here.")).cwd).toEndWith("/one");
  const saved = () => JSON.parse(readFileSync(join(k.d.home, "bots-v1/active/index.json"), "utf8")).routing.homes ?? {};
  expect(Object.values(saved())).toEqual(["two"]);
}, 90_000);
