/** From its chat on the Chat page a teammate goes to other boards without a ticket and comes back with one answer (contracts/api.md, "Chat page": trips). */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, fixtureBot } from "./huddle-bots";
import { startMcp } from "./mcp";
import { type Kit, T, done, start } from "./others-chat";
import { asUser } from "./user-browser";

type Plan = { match: string; text?: string; calls?: { method: string; path: string; body?: unknown; waitFile?: string }[] };
const chat = `/api/chat-page/chats/${defaultId}`;
const BACK = "Back from your visits";
const WOKEN = "Woken by the board";
let k: Kit, dir: string, n = 0;
const gates: (() => void)[] = [];
const user = (m: string, p: string, b?: unknown) => asUser(k.d.url, m, p, b);
/** The stand-in wraps every reply in a run's own words. */
const bare = (t: string | null) => t?.replace(/^Work complete\.\n/, "").replace(/\nCKANBAN_RESULT[^]*$/, "") ?? null;
const view = async () => { const v = (await user("GET", chat)).data; for (const e of v.entries) if (e.kind === "reply") e.text = bare(e.text); return v; };
const argv = (): any[] => (existsSync(k.d.env.FAKE_ARGS_FILE!) ? readJsonl(k.d.env.FAKE_ARGS_FILE!) : []).filter((x: any) => !x.side);
const runs = (words: string) => argv().filter((x) => x.prompt?.includes(words));
/** Runs whose message begins so: a visit's starts with what it is to do there. */
const visits = (ask: string) => argv().filter((x) => x.prompt?.startsWith(ask));
const answers = () => runs(BACK);
const texts = async () => (await view()).entries.filter((e: any) => e.kind === "user" || e.kind === "reply").map((e: any) => `${e.kind}: ${e.text}`);
const homeFile = () => JSON.parse(readFileSync(join(k.d.home, `profiles/one/chats/home${defaultId}.json`), "utf8"));
const gate = () => { const file = join(dir, `gate${++n}`); const open = () => writeFileSync(file, ""); gates.push(open); return { file, open }; };
const wait = (file: string) => [{ method: "GET", path: "/api/profiles", waitFile: file }];
const go = (board: string, ask: string, more = {}) => ({ method: "POST", path: `${chat}/trips`, body: { board, ask, ...more } });
/** What the stand-in does; a visit's message begins with its ask and also holds the user's words, so visits come first. */
const plans = (...l: Plan[]) => { writeFileSync(`${k.plan}.new`, JSON.stringify(l)); renameSync(`${k.plan}.new`, k.plan); };
const say = async (text: string) => expect((await user("POST", `${chat}/messages`, { text, typed: true })).status).toBe(202);
const free = () => until(async () => { const v = await view(); return !v.chat.running && !v.trips.length && v; }, 40_000, "every visit answered");
const lines = async () => (await view()).trips as any[];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "ck-contract-trips-"));
  k = await start("trips", (home) => {
    writeFileSync(join(home, "profiles/two/profile.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(home, "profiles/two/profile.json"), "utf8")), name: "Flower shop" }));
    mkdirSync(join(home, "profiles/three"), { recursive: true });
    writeFileSync(join(home, "profiles/three/profile.json"), JSON.stringify({ name: "Bakery", slug: "three", path: join(dir, "bakery"), workspace: "folder", createdAt: "2026-09-03T08:00:00.000Z" }));
    mkdirSync(join(dir, "bakery"));
  }, { FAKE_ENV_KEYS: "CKANBAN_TEAM_TOKEN,CKANBAN_QUICK_CHAT,SHOP_KEY,HOME_KEY" });
  for (const [board, envName] of [["one", "HOME_KEY"], ["two", "SHOP_KEY"]]) {
    const r = await user("POST", "/api/passes", { name: envName, envName, kind: "key", secret: `value-of-${envName}`, board });
    expect(r.status, r.text).toBe(201);
  }
}, 90_000);
// A test that fails leaves nothing waiting for the next.
afterEach(() => { for (const open of gates.splice(0)) open(); });
afterAll(async () => { await k?.stop(); rmSync(dir, { recursive: true, force: true }); }, 30_000);

test("a question goes to the other board and comes back as one answer, with that board's folder and saved keys and no ticket", async () => {
  const g = gate();
  plans(
    { match: "Look up the sales", calls: wait(g.file), text: "52 euro today." },
    { match: BACK, text: "The flower shop earned 52 euro." },
    { match: "How much today?", calls: [go("flower SHOP", "Look up the sales")], text: "I'm looking in the flower shop." },
  );
  await say("How much today?");
  const run = await until(() => visits("Look up the sales")[0], 20_000, "the visit");
  expect(run.cwd).toEndWith("/two");
  expect(run.prompt).toContain("How much today?");
  // The keys of the board it is on, and none of the board its own chat is on.
  expect([run.env.SHOP_KEY, run.env.HOME_KEY ?? null]).toEqual(["value-of-SHOP_KEY", null]);
  expect(run.env.CKANBAN_QUICK_CHAT).toStartWith("two/trip");
  await until(async () => !(await view()).chat.running, 10_000, "the reply");
  const [line] = await lines();
  expect(line).toMatchObject({ board: "two", name: "Flower shop", state: "away" });
  const v = await view();
  expect(v.entries.find((e: any) => e.text === "I'm looking in the flower shop.").asked).toBe(line.asked);
  // Another message is answered meanwhile.
  plans({ match: "And the weather?", text: "Sunny." }, { match: BACK, text: "The flower shop earned 52 euro." });
  await say("And the weather?");
  await until(async () => (await texts()).at(-1) === "reply: Sunny.", 15_000, "the other answer");
  g.open();
  const end = await free();
  expect((await texts()).slice(-3)).toEqual(["user: And the weather?", "reply: Sunny.", "reply: The flower shop earned 52 euro."]);
  expect(end.entries.at(-1).visited).toEqual([{ board: "two", name: "Flower shop", chat: line.chat, state: "back", took: expect.any(Number) }]);
  expect(answers().at(-1)!.prompt).toContain("52 euro today.");
  expect((await k.d.api("GET", T("two"))).data).toHaveLength(0);
  // Its chat can be read, by the user only, and stands in no list.
  const path = `/api/profiles/two/chats/${line.chat}`;
  expect((await user("GET", path)).status).toBe(200);
  expect(JSON.stringify((await user("GET", `${path}/conversation`)).data)).toContain("52 euro today.");
  expect((await fetch(k.d.url + path, { headers: { "x-ckanban-quick-chat": "one/x" } })).status).toBe(403);
  expect((await user("DELETE", path)).status).toBe(409);
  expect((await user("POST", `${path}/messages`, { text: "hi" })).status).toBe(409);
  expect(JSON.stringify((await user("GET", "/api/profiles/two/chats")).data)).not.toContain(line.chat);
}, 120_000);

test("two boards get one answer; the one that fails says why and can try again", async () => {
  const before = answers().length;
  rmSync(join(dir, "bakery"), { recursive: true });
  plans(
    { match: "Count the roses", text: "12 roses." },
    { match: "Count the rolls", text: "30 rolls." },
    { match: BACK, text: "One answer." },
    { match: "How many of both?", calls: [go("two", "Count the roses"), go("three", "Count the rolls")], text: "Looking in both." },
  );
  await say("How many of both?");
  const v = await free();
  expect(answers()).toHaveLength(before + 1);
  const told = answers().at(-1)!.prompt;
  expect(told).toContain("12 roses.");
  expect(told).toContain("didn't work");
  const [ok, bad] = v.entries.at(-1).visited;
  expect([ok.state, bad.state, typeof bad.why]).toEqual(["back", "failed", "string"]);
  expect(bad.why.length).toBeGreaterThan(5);
  // Only the user presses it.
  mkdirSync(join(dir, "bakery"));
  const again = `${chat}/trips/three/${bad.chat}/again`;
  expect((await fetch(k.d.url + again, { method: "POST", headers: { "content-type": "application/json", "x-ckanban-quick-chat": "one/x" }, body: "{}" })).status).toBe(403);
  expect((await user("POST", again, {})).status).toBe(200);
  await until(() => answers().length === before + 2, 30_000, "the second answer");
  await free();
  expect(answers().at(-1)!.prompt).toContain("30 rolls.");
}, 120_000);

test("a visit that asks goes on with the user's exact words, in the same chat", async () => {
  plans(
    { match: "Refund the order", text: "Refund all or half?" },
    { match: BACK, text: "All or half?" },
    { match: "Give the money back", calls: [go("two", "Refund the order")], text: "On it." },
  );
  await say("Give the money back");
  const v = await free();
  const { chat: visit } = v.entries.at(-1).visited[0];
  plans(
    { match: "They chose", text: "Refunded half." },
    { match: BACK, text: "Half is back." },
    { match: "Half, please.", calls: [go("two", "They chose", { visit })], text: "Doing that." },
  );
  await say("Half, please.");
  await until(async () => (await texts()).at(-1) === "reply: Half is back.", 30_000, "the answer");
  const run = visits("They chose").at(-1)!;
  expect(run.env.CKANBAN_QUICK_CHAT).toBe(`two/${visit}`);
  expect(run.args.join(" ")).toContain("--resume");
  expect(run.prompt).toContain("Half, please.");
}, 90_000);

test("a visit that got more messages while it worked ends and its answer comes back", async () => {
  plans(
    { match: "Count the tulips", text: "9 tulips." },
    { match: "How many tulips?", calls: [go("two", "Count the tulips [merge:2]")], text: "Counting." },
  );
  await say("How many tulips?");
  await until(() => visits("Count the tulips").length, 20_000, "the visit");
  await until(async () => !(await view()).chat.running, 10_000, "the reply");
  const [{ chat: visit }] = await lines();
  plans(
    { match: BACK, text: "Nine, four and two." },
    { match: "Also the lilies", text: "9 tulips, 4 lilies, 2 irises." },
    { match: "And the others?", calls: ["Also the lilies", "And the irises"].map((ask) => go("two", ask, { visit })), text: "Asked for those too." },
  );
  await say("And the others?");
  // Well under the time the board gives a run that went quiet.
  await until(async () => (await texts()).at(-1) === "reply: Nine, four and two.", 9_000, "the answer");
  expect(await lines()).toEqual([]);
  expect(visits("Count the tulips")).toHaveLength(1);
  expect(answers().at(-1)!.prompt).toContain("4 lilies, 2 irises.");
}, 60_000);

test("Stop ends a visit and no answer comes from it", async () => {
  const [before, g] = [answers().length, gate()];
  plans({ match: "Read every page", calls: wait(g.file), text: "Never." }, { match: "Read it all", calls: [go("two", "Read every page")], text: "Reading." });
  await say("Read it all");
  await until(() => visits("Read every page")[0], 20_000, "the visit");
  await until(async () => !(await view()).chat.running, 10_000, "the reply");
  const [t] = await lines();
  expect((await user("POST", `${chat}/trips/two/${t.chat}/stop`, {})).data).toEqual({ ok: true, stopped: true });
  expect(await lines()).toEqual([]);
  await Bun.sleep(3000);
  expect(answers()).toHaveLength(before);
  g.open();
}, 60_000);

test("the user writes just as the answer comes: both get theirs, and the answer comes once", async () => {
  const [before, g] = [answers().length, gate()];
  plans(
    { match: "Find the opening hours", text: "Nine to five." },
    { match: "One more thing", text: "Sure." },
    { match: BACK, calls: wait(g.file), text: "Open nine to five." },
    { match: "When is it open?", calls: [go("two", "Find the opening hours")], text: "Looking." },
  );
  await say("When is it open?");
  await until(() => answers().length === before + 1, 30_000, "the answer's turn");
  await say("One more thing");
  await until(async () => (await texts()).includes("reply: Sure."), 15_000, "the reply to the message");
  g.open();
  await free();
  const said = await texts();
  expect(said.filter((x: string) => x === "reply: Open nine to five.")).toHaveLength(1);
  expect(said.filter((x: string) => x === "user: One more thing")).toHaveLength(1);
}, 90_000);

test("ticket news at the same time keep their own turn", async () => {
  const [woken, g] = [runs(WOKEN).length, gate()];
  k.s.set("cakes", [done]);
  plans(
    { match: "Weigh the flour", calls: wait(g.file), text: "Two kilos." },
    { match: WOKEN, text: "The cakes are done." },
    { match: BACK, text: "Two kilos of flour." },
    { match: "Bake and weigh", calls: [{ method: "POST", path: T("one"), body: { title: "Cakes", body: "[fake:cakes]", status: "ready", mode: "auto" } }, go("two", "Weigh the flour")], text: "Both." },
  );
  await say("Bake and weigh");
  await until(() => runs(WOKEN).length > woken, 40_000, "the news");
  g.open();
  await free();
  const said = await texts();
  expect(said.filter((x: string) => x === "reply: The cakes are done.")).toHaveLength(1);
  expect(said.filter((x: string) => x === "reply: Two kilos of flour.")).toHaveLength(1);
}, 120_000);

test("a restart in the middle loses nothing and answers once", async () => {
  const g = gate();
  plans(
    { match: "Check the stock", calls: wait(g.file), text: "Seven left." },
    { match: BACK, text: "Seven are left." },
    { match: "How many left?", calls: [go("two", "Check the stock")], text: "Checking." },
  );
  await say("How many left?");
  await until(() => visits("Check the stock")[0], 20_000, "the visit");
  await until(async () => !(await view()).chat.running, 10_000, "the reply");
  k.d.kill();
  await k.d.exited();
  expect(homeFile().homeTrips).toHaveLength(1);
  g.open();
  // What it is sent now is the board's "go on", or all of it again.
  plans({ match: BACK, text: "Seven are left." }, { match: "How many left?", text: "Seven left." });
  await k.d.respawn();
  await free();
  expect((await texts()).filter((x: string) => x === "reply: Seven are left.")).toHaveLength(1);
}, 120_000);

test("go_to_board in the teammate's chat; on the visit itself it, the forms and the key box aren't shown", async () => {
  const [a, b] = [gate(), gate()];
  plans({ match: "Look around", calls: wait(b.file), text: "Nice." }, { match: BACK, text: "It is nice." }, { match: "Is it nice?", calls: wait(a.file), text: "Looking." });
  await say("Is it nice?");
  const own = await until(() => argv().find((x) => x.prompt?.startsWith("Is it nice?")), 20_000, "the reply");
  const pass = (e: any) => ({ env: { CKANBAN_QUICK_CHAT: e.CKANBAN_QUICK_CHAT, CKANBAN_TEAM_TOKEN: e.CKANBAN_TEAM_TOKEN } });
  const mcp = await startMcp(k.d, pass(own.env));
  const r = await mcp.call("go_to_board", { board: "Flower shop", ask: "Look around" });
  expect(r.text).toContain("You are on your way to \"Flower shop\" (board two, visit trip");
  expect((await mcp.call("go_to_board", { board: "Nowhere", ask: "x" })).text).toContain("Flower shop");
  await mcp.close();
  a.open();
  const trip = await until(() => visits("Look around")[0], 20_000, "the visit");
  const there = await startMcp(k.d, pass(trip.env));
  expect((await there.call("go_to_board", { board: "three", ask: "x" })).text).toContain("on a visit already");
  expect((await there.call("ask_questions", { questions: [{ question: "Red?", options: [{ label: "Yes" }, { label: "No" }] }] })).text).toContain("isn't in this visit");
  expect((await there.call("ask_keys", { keys: [{ envName: "NEW_KEY", label: "New" }], reason: "x" })).text).toContain("isn't in this visit");
  await there.close();
  b.open();
  await free();
}, 90_000);

test("a visit runs on each AI, as the teammate's own", async () => {
  for (const ai of ["codex", "gemini", "grok"]) {
    const bot = fixtureBot(k.d, `pal-${ai}`, { provider: ai });
    const path = `/api/chat-page/chats/${bot}`;
    const log = k.d.env[ai === "codex" ? "FAKE_CODEX_LOG" : ai === "grok" ? "FAKE_GROK_LOG" : "FAKE_AGY_LOG"]!;
    const passOf = (where: string) => {
      const text = existsSync(log) ? readFileSync(log, "utf8") : "";
      return text.split("\n").filter((l) => l.includes(where) && l.includes("CKANBAN_TEAM_TOKEN")).at(-1);
    };
    // Codex's stand-in is slow by a word; the others work until their file ends.
    const [g, hold] = [gate(), join(dir, `${ai}.sh`)];
    writeFileSync(hold, `until [ -e ${g.file} ]; do kill -0 ${process.pid} 2>/dev/null || exit 1; sleep 0.1; done\necho Fine.\n`);
    expect((await user("POST", `${path}/messages`, { text: `SLOW RUN-FILE ${hold}`, typed: true })).status).toBe(202);
    const line = await until(() => passOf(`one/home${bot}`), 20_000, `${ai}'s pass`);
    const token = /CKANBAN_TEAM_TOKEN"(?:,"value")?:"([^"]+)"/.exec(line)?.[1] ?? "";
    const r = await k.d.api("POST", `${path}/trips`, { board: "two", ask: "Look there" }, { "x-ckanban-quick-chat": `one/home${bot}`, "x-ckanban-team-pass": token });
    expect([ai, r.status, r.text]).toEqual([ai, 200, expect.stringContaining("trip")]);
    g.open();
    const v = await until(async () => { const x = (await user("GET", path)).data; return x.entries.at(-1)?.visited && !x.chat.running && x; }, 40_000, `${ai}'s answer`);
    expect([ai, v.entries.at(-1).visited[0].state]).toEqual([ai, "back"]);
    expect((await user("GET", `/api/profiles/two/chats/${v.entries.at(-1).visited[0].chat}`)).data.ai).toBe(ai);
  }
}, 180_000);
