// Outside-in contract: a second Claude account that takes over at the usage limit (contracts/api.md "Claude's
// accounts"). Every account here is a stand-in: a config folder of the test's own, whose sign-in, address and limit the
// fake `claude` reads from small files in it (`.fake-auth`, `.fake-email`, `.fake-limit`). Never the real ~/.claude, the
// Keychain or Anthropic. With one account nothing may change: launch-golden.test.ts holds those runs' options.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { readJsonl } from "./files";
import { fixtureBot, startRoomDaemon } from "./huddle-bots";
import { phone, writeRemoteJson } from "./phone";
import { Scripts, scriptDir, settled, view } from "./runs";

const SLUG = "two";
const P = `/api/profiles/${SLUG}`;
const T = (id: string) => `${P}/tickets/${id}`;
const CHROME_PICK = { kind: "chrome", id: "dev-work-1" };
const LINE = /^Claude reached its limit at \d{1,2}:\d\d and carried on with your second account\.$/;
const s = new Scripts(scriptDir(mkdtempSync(join(tmpdir(), "ck-contract-two-"))));
let d: Daemon;
/** The second account's folder, once it is signed in. */
let second = "";

const main = () => d.env.CLAUDE_CONFIG_DIR!;
const listFile = () => join(d.home, "claude-accounts.json");
const accounts = async () => (await d.api("GET", "/api/claude-signin/accounts")).data;
const row = async (id: string) => (await accounts()).accounts.find((a: any) => a.id === id);
const user = (method: string, path: string, body?: unknown) => phone(d, method, path, body);
const change = (what: string, body: unknown) => user("POST", `/api/claude-signin/accounts/${what}`, body);
const inSeconds = (n: number) => Math.floor(Date.now() / 1000) + n;
/** The account in folder `dir` is out of usage until then (epoch seconds). */
const limit = (dir: string, until = inSeconds(3600)) => writeFileSync(join(dir, ".fake-limit"), String(until));
/** The account in folder `dir` is past its limit and goes on with extra credit until then. `type`: which limit. */
const credit = (dir: string, until = inSeconds(3600), type = "five_hour") => writeFileSync(join(dir, ".fake-credit"), `${until} ${type}`);
/** The board's own small jobs hit the limit too. Off elsewhere: one of those could find it before the run a test is about. */
const smallJobsToo = (yes: boolean) => (yes ? rmSync(join(main(), ".fake-side-free"), { force: true }) : writeFileSync(join(main(), ".fake-side-free"), ""));
const calls = (): any[] => (existsSync(d.env.FAKE_ARGS_FILE!) ? readJsonl(d.env.FAKE_ARGS_FILE!) : []);
const isRun = (c: any) => !c.side && c.args.includes("--input-format");
const runsOf = (id: string) => calls().filter((c) => isRun(c) && c.env?.CKANBAN_TICKET === `${SLUG}/${id}`);
const folders = (list: any[]) => list.map((c) => (c.env.CLAUDE_CONFIG_DIR === main() ? "main" : c.env.CLAUDE_CONFIG_DIR === second ? "second" : c.env.CLAUDE_CONFIG_DIR));
const session = (c: any) => c.args[Math.max(c.args.indexOf("--session-id"), c.args.indexOf("--resume")) + 1];
const accountLines = (v: any) => (v.boardNotes ?? []).filter((n: any) => / and carried on with your /.test(n.text));
const conversation = async (id: string) => (await d.api("GET", `${T(id)}/conversation`)).data.entries as any[];

async function ticket(title: string, body = "", more: Record<string, unknown> = {}): Promise<string> {
  const r = await d.api("POST", `${P}/tickets`, { title, body, mode: "auto", status: "ready", ...more });
  expect(r.status).toBe(201);
  return r.data.id;
}

/** Signs an account in as `email` through the sheet's routes; the last answer. */
async function signIn(account: string, email: string): Promise<any> {
  const start = await user("POST", "/api/claude-signin/start", { account });
  expect(start.status).toBe(200);
  expect(start.data.login).toMatchObject({ state: "waiting", url: expect.stringContaining("https://") });
  const r = await user("POST", "/api/claude-signin/paste", { id: start.data.login.id, code: `good:${email}#state` });
  expect(r.status).toBe(200);
  return r.data.login;
}

/** Every account with usage left, the main one chosen, "Switch by itself" on: the board started again on that list. */
async function fresh(edit: (saved: any) => void = () => {}) {
  // A ticket an earlier test left waiting for a limit would carry on by itself and find the next limit first.
  const tickets: any[] = (await d.api("GET", `${P}/tickets`)).data;
  for (const t of tickets) if (t.outcome === "limit") expect((await user("DELETE", T(t.id))).status).toBe(204);
  d.kill();
  await d.exited();
  smallJobsToo(false);
  for (const dir of [main(), second]) for (const f of [".fake-limit", ".fake-credit", ".fake-signed-out", ".fake-model"]) rmSync(join(dir, f), { force: true });
  writeFileSync(join(second, ".fake-auth"), "ok");
  const saved = JSON.parse(readFileSync(listFile(), "utf8"));
  Object.assign(saved, { chosen: "default", auto: true, limits: {} });
  delete saved.extraCredit;
  delete saved.modelLimits;
  for (const a of saved.accounts) if (second.endsWith(`/${a.id}`)) a.ready = true;
  edit(saved);
  writeFileSync(listFile(), JSON.stringify(saved));
  await d.respawn();
}

beforeAll(async () => {
  d = await startRoomDaemon({
    env: {
      FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", FAKE_UUIDS: "1", CKANBAN_TICK_MS: "300",
      FAKE_SIDE_JSON: "1", FAKE_ARGS_SIDE: "1", FAKE_SIDE_STDIN: "1", FAKE_ENV_KEYS: "CLAUDE_CONFIG_DIR,CKANBAN_TICKET,CKANBAN_QUICK_CHAT,CKANBAN_HUDDLE_AGENT",
    },
    before: ({ home, claudeDir }) => {
      writeRemoteJson(home, true);
      writeFileSync(join(claudeDir, ".fake-email"), "main@example.com");
      // What the accounts share, and an account closed long ago whose folder is still there.
      mkdirSync(join(claudeDir, "skills", "notes"), { recursive: true });
      writeFileSync(join(claudeDir, "skills", "notes", "SKILL.md"), "Notes.");
      writeFileSync(join(claudeDir, "settings.json"), "{}");
      mkdirSync(join(home, "claude-accounts", "b"), { recursive: true });
      writeFileSync(join(home, "claude-accounts", "b", ".fake-auth"), "ok");
      writeFileSync(join(home, "claude-accounts.json"), JSON.stringify({ accounts: [{ id: "default", name: "A" }, { id: "b", name: "B" }], active: "b", auto: true, out: {} }));
      const seen = "2026-11-01T10:00:00.000Z";
      writeFileSync(join(home, "browsers.json"), JSON.stringify({ browsers: [{ deviceId: CHROME_PICK.id, name: "Work", label: "Browser 1", osPlatform: "mac", firstSeenAt: seen, lastSeenAt: seen, hint: null }], listedAt: seen, connected: [CHROME_PICK.id] }));
    },
  });
  smallJobsToo(false);
  expect((await d.api("POST", "/api/profiles", { name: "Two", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

describe("the list", () => {
  test("an account from an older list shows as signed out and does no work, though its folder still says it is signed in", async () => {
    const v = await accounts();
    expect(v).toMatchObject({ auto: true, canAdd: true });
    expect(v.accounts.map((a: any) => [a.id, a.name, a.main, a.signedIn !== false, a.chosen, a.inUse])).toEqual([
      ["default", "Main account", true, true, true, true],
      ["b", "Second account", false, false, false, false],
    ]);
    expect((await change("choose", { id: "b" })).status).toBe(409);
    limit(main());
    const id = await ticket("Rests with an old account");
    const t = await settled(d, SLUG, id, (x) => x.outcome === "limit");
    expect(folders(runsOf(id))).toEqual(["main"]);
    expect(accountLines(t)).toEqual([]);
    await d.api("PATCH", T(id), { status: "backlog" });
    rmSync(join(main(), ".fake-limit"));
  }, 60_000);

  test("only the user changes it", async () => {
    for (const [path, body] of [["start", { account: "new" }], ["accounts/choose", { id: "default" }], ["accounts/auto", { on: false }], ["accounts/remove", { id: "b" }]] as const) {
      expect((await d.api("POST", `/api/claude-signin/${path}`, body, { "x-ckanban-run": `${SLUG}/t_x` })).status).toBe(403);
    }
    expect(existsSync(join(d.home, "claude-accounts", "b"))).toBe(true);
    expect((await change("choose", { id: "nobody" })).status).toBe(404);
    expect((await change("remove", { id: "default" })).status).toBe(400);
    expect((await user("POST", "/api/claude-signin/start", { account: "nobody" })).status).toBe(404);
  }, 60_000);

  test("Add account: a new folder with its own sign-in and shared chats; the same account twice is refused", async () => {
    // The old one goes first, so the new one is the second. Nothing it shares is touched.
    expect((await change("remove", { id: "b" })).data.accounts).toHaveLength(1);
    const base = join(d.home, "claude-accounts");
    const same = await signIn("new", "main@example.com");
    expect(same).toMatchObject({ state: "failed", error: expect.stringContaining("on the list already") });
    await until(() => readdirSync(base).filter((f) => f.startsWith("account-")).length === 0, 10_000, "the unused folder to go");
    expect((await accounts()).accounts).toHaveLength(1);

    expect(await signIn("new", "second@example.com")).toMatchObject({ state: "done", error: null });
    const v = await accounts();
    expect(v.accounts[1]).toMatchObject({ name: "Second account", email: "second@example.com", signedIn: true, chosen: false, inUse: false });
    second = join(base, v.accounts[1].id);
    expect(lstatSync(second).mode & 0o777).toBe(0o700);
    for (const f of ["projects", "skills", "settings.json"]) expect(lstatSync(join(second, f)).isSymbolicLink()).toBe(true);
    // Nothing the board keeps or says holds the code.
    expect(readFileSync(listFile(), "utf8") + d.log()).not.toContain("#state");
  }, 60_000);
});

describe("at the limit", () => {
  test("a ticket finishes the same conversation on the second account, with one line; after the reset new runs are back on the first", async () => {
    await fresh();
    const tag = s.set("moves", [{ summary: "Finished on the second." }]);
    const reset = inSeconds(20);
    limit(main(), reset);
    const id = await ticket("Moves over", `x ${tag}`);
    const v = await settled(d, SLUG, id, (x) => x.outcome === "done");
    const runs = runsOf(id);
    expect(folders(runs)).toEqual(["main", "second"]);
    expect(session(runs[1])).toBe(session(runs[0]));
    expect(runs[1].args).toContain("--resume");
    expect(v.limit ?? null).toBeNull();
    const lines = await until(async () => { const l = accountLines(await view(d, SLUG, id)); return l.length ? l : null; }, 10_000, "the line");
    expect(lines).toHaveLength(1);
    expect(lines[0].text).toMatch(LINE);
    // The chat holds neither Claude Code's limit message nor what the board told Claude.
    const said = JSON.stringify(await conversation(id));
    expect(said).not.toContain("session limit");
    expect(said).not.toContain("moved it to another account");
    expect(said).toContain("Finished on the second.");
    expect(await row("default")).toMatchObject({ chosen: true, inUse: false, fullUntil: new Date(reset * 1000).toISOString() });

    const during = await ticket("During the limit");
    await settled(d, SLUG, during, (x) => x.outcome === "done");
    await until(() => Date.now() > reset * 1000 + 500, 30_000, "the reset");
    const after = await ticket("After the reset");
    expect(accountLines(await settled(d, SLUG, after, (x) => x.outcome === "done"))).toEqual([]);
    expect(folders(runsOf(after))).toEqual(["main"]);
    if (runsOf(during).length === 1) expect(folders(runsOf(during))).toEqual(["second"]);
  }, 90_000);

  test("every account full: work waits for the earliest reset, without going round", async () => {
    await fresh();
    const [first, later] = [inSeconds(1800), inSeconds(7200)];
    limit(main(), later);
    limit(second, first);
    const id = await ticket("Everything is full");
    const v = await settled(d, SLUG, id, (x) => x.outcome === "limit");
    expect(v.limit).toMatchObject({ auto: true, resetAt: new Date(first * 1000).toISOString() });
    // The usage box and the Claude card name the same time as the ticket, not the chosen account's.
    expect((await d.api("GET", "/api/plan")).data).toMatchObject({ fullUntil: v.limit.resetAt, credit: true });
    expect((await change("credit", { on: false })).status).toBe(200);
    expect((await d.api("GET", "/api/plan")).data).toMatchObject({ fullUntil: v.limit.resetAt, credit: false });
    await Bun.sleep(1500);
    expect(folders(runsOf(id))).toEqual(["main", "second"]);
    // Room again on one of them: it goes on by itself.
    rmSync(join(second, ".fake-limit"));
    await d.api("PATCH", T(id), { status: "backlog" });
  }, 60_000);

  test("Switch by itself off: work waits, and goes on once the user chooses the other account", async () => {
    await fresh();
    expect((await change("auto", { on: false })).data.auto).toBe(false);
    limit(main());
    const id = await ticket("Waits for the user");
    const v = await settled(d, SLUG, id, (x) => x.outcome === "limit");
    expect(accountLines(v)).toEqual([]);
    await Bun.sleep(1500);
    expect(folders(runsOf(id))).toEqual(["main"]);
    const account = second.split("/").at(-1);
    expect((await change("choose", { id: account })).data.accounts[1]).toMatchObject({ chosen: true, inUse: true });
    await settled(d, SLUG, id, (x) => x.outcome === "done");
    expect(folders(runsOf(id))).toEqual(["main", "second"]);
    expect(session(runsOf(id)[1])).toBe(session(runsOf(id)[0]));
  }, 60_000);

  test("a ticket's own \"don't continue automatically\" still wins", async () => {
    await fresh();
    limit(main());
    const id = await ticket("Stays put", "", { status: "backlog" });
    await d.api("POST", `${T(id)}/limit`, { auto: false });
    await d.api("PATCH", T(id), { status: "ready" });
    const v = await settled(d, SLUG, id, (x) => x.outcome === "limit");
    expect(v.limit.auto).toBe(false);
    await Bun.sleep(1500);
    expect(folders(runsOf(id))).toEqual(["main"]);
  }, 60_000);

  test("a second account that turns out to be signed out is left alone until it is signed in again", async () => {
    // Claude Code's own check says so before anything runs there.
    await fresh();
    writeFileSync(join(second, ".fake-auth"), "out");
    limit(main());
    const id = await ticket("Second is signed out");
    const v = await settled(d, SLUG, id, (x) => x.outcome === "limit");
    expect(accountLines(v)).toEqual([]);
    expect(folders(runsOf(id))).toEqual(["main"]);
    expect((await accounts()).accounts[1]).toMatchObject({ signedIn: false, email: "second@example.com" });
    // Only a run finds out: the ticket rests for the limit all the same.
    await fresh();
    writeFileSync(join(second, ".fake-signed-out"), "1");
    limit(main());
    const other = await ticket("Second fails in a run");
    const w = await settled(d, SLUG, other, (x) => x.outcome === "limit");
    expect(folders(runsOf(other))).toEqual(["main", "second"]);
    expect(w.error).toContain("session limit");
    expect((await accounts()).accounts[1]).toMatchObject({ signedIn: false });
    // Signed in again, it takes over.
    rmSync(join(second, ".fake-signed-out"));
    expect(await signIn(second.split("/").at(-1)!, "second@example.com")).toMatchObject({ state: "done" });
    const third = await ticket("Second is back");
    await settled(d, SLUG, third, (x) => x.outcome === "done");
    expect(folders(runsOf(third))).toEqual(["second"]);
  }, 90_000);

  test("a run that uses the user's own Chrome carries on without it and is told so", async () => {
    await fresh();
    await until(async () => (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.length >= 1, 15_000, "the browser setup");
    expect((await user("PATCH", "/api/board-browsers", { ownChrome: true })).status).toBe(200);
    expect((await user("PATCH", P, { browsers: [{ kind: "ask" }, CHROME_PICK] })).status).toBe(200);
    limit(main());
    const id = await ticket("Look at a page", "", { status: "backlog" });
    expect((await user("PATCH", T(id), { browsers: [CHROME_PICK], status: "ready" })).status).toBe(200);
    await settled(d, SLUG, id, (x) => x.outcome === "done");
    const runs = runsOf(id);
    expect(folders(runs)).toEqual(["main", "second"]);
    expect(runs[0].args).toContain("--chrome");
    expect(runs[1].args).not.toContain("--chrome");
    expect(runs[1].prompt).toContain("Claude in Chrome isn't available from here on");
    expect(runs[1].args.join("\n")).toContain("# Claude in Chrome\nClaude in Chrome (the user's own Chrome) isn't available in this run");
    expect(runs[0].args.join("\n")).not.toContain("isn't available in this run");
  }, 60_000);

  test("a visiting teammate answers on the second account", async () => {
    // The ticket first: the board's own small jobs about a new one would find the limit before the visitor does.
    const id = await ticket("Somebody else sits here", "", { status: "review" });
    await fresh();
    fixtureBot(d, "guest", { provider: "claude" });
    limit(main());
    const said = await user("POST", `${T(id)}/chat`, { text: "@guest what do you think?" });
    expect(said.data.guestTurn).toMatch(/^g_/);
    const turn = await until(async () => {
      const t = (await d.api("GET", `${T(id)}/guests`)).data.turns.find((x: any) => x.id === said.data.guestTurn);
      return t && ["done", "failed", "cut", "held"].includes(t.status) ? t : null;
    }, 30_000, "the visitor's answer");
    expect(turn).toMatchObject({ status: "done", hasAnswer: true });
    expect(folders(runsOf(id))).toEqual(["main", "second"]);
    const lines = await until(async () => { const l = accountLines(await view(d, SLUG, id)); return l.length ? l : null; }, 10_000, "the line");
    expect(lines.map((n: any) => LINE.test(n.text))).toEqual([true]);
  }, 60_000);

  test("a meeting's seats go on together, with one line in the room", async () => {
    // The ticket first: the board's own small jobs about a new one would find the limit before the seats do.
    const id = await ticket("Meet about it", "", { status: "backlog" });
    await fresh();
    for (const name of ["ann", "bob"]) fixtureBot(d, name, { provider: "claude", mode: "tagged" });
    limit(main());
    const h = await d.api("POST", `${P}/huddles`, { ticketId: id, roster: ["ann", "bob"].map((n) => ({ botId: fixtureBot(d, n) })) });
    expect(h.status).toBe(201);
    const seats = () => calls().filter((c) => isRun(c) && c.env?.CKANBAN_HUDDLE_AGENT?.startsWith(`${h.data.id}/`));
    let ps: any[] = [];
    await until(async () => {
      ps = (await d.api("GET", `${P}/huddles/${h.data.id}`)).data.huddle.participants.filter((p: any) => p.kind === "agent");
      return ps.length === 2 && ps.every((p: any) => p.status === "idle") && seats().length >= 3;
    }, 25_000, "both seats idle").catch((e) => { throw new Error(`${e.message}: ${JSON.stringify([ps, folders(seats())])}`); });
    expect(new Set(folders(seats()))).toEqual(new Set(["main", "second"]));
    const room = readJsonl(join(d.home, "profiles", SLUG, "huddles", `${h.data.id}.messages.jsonl`)) as any[];
    expect(room.filter((m) => LINE.test(m.text))).toHaveLength(1);
    expect(room.filter((m) => /usage limit|paused/i.test(m.text))).toEqual([]);
    expect((await d.api("POST", `${P}/huddles/${h.data.id}/close`, {})).status).toBe(200);
  }, 90_000);

  test("a quick chat and a small job go on too", async () => {
    await fresh();
    limit(main());
    const c = await user("POST", `${P}/chats`, { text: "What is in this folder?" });
    expect(c.status).toBeLessThan(300);
    const cid = c.data.id;
    const mine = () => calls().filter((x) => isRun(x) && x.env?.CKANBAN_QUICK_CHAT === `${SLUG}/${cid}`);
    await until(async () => { const x = (await d.api("GET", `${P}/chats/${cid}`)).data; return !x.running && x.started && mine().length === 2; }, 30_000, "the reply");
    expect(folders(mine())).toEqual(["main", "second"]);
    const said = await until(async () => {
      const e = (await d.api("GET", `${P}/chats/${cid}/conversation`)).data.entries as any[];
      return e.some((x) => x.kind === "board") ? e : null;
    }, 10_000, "the line");
    expect(said.filter((x) => x.kind === "board").map((x) => LINE.test(x.text))).toEqual([true]);
    expect(JSON.stringify(said)).not.toContain("session limit");

    // A small job: "in plain words", one short answer outside any conversation, on an account that just ran out.
    await fresh();
    const tag = s.set("long", [{ text: "A long answer about rows and pages. ".repeat(30) }]);
    const id = await ticket("Explain it", `x ${tag}`);
    await settled(d, SLUG, id, (x) => x.outcome === "done");
    smallJobsToo(true);
    limit(main());
    const reply = (await conversation(id)).findLast((e: any) => e.role === "assistant" && e.kind === "text");
    const before = calls().length;
    const r = await d.api("POST", `${T(id)}/simplify`, { uuid: reply.uuid });
    expect(r.data).toMatchObject({ text: "In plain words: it is done.", cached: false });
    // The board's other small jobs may ask at the same moment, so one of those can be the one that finds the limit.
    const asked = calls().slice(before).filter((x) => x.side);
    expect(folders(asked)).toContain("main");
    expect(folders(asked.filter((x) => x.prompt?.includes("A long answer about rows"))).at(-1)).toBe("second");
  }, 90_000);
});

/** The run log's events of a ticket, and what Claude still did after the first one that says extra credit is in use. */
const eventsOf = (id: string): any[] => readJsonl(join(d.home, "profiles", SLUG, "tickets", id, "activity.jsonl")).map((l: any) => l.event);
const workOnCredit = (id: string) => {
  const all = eventsOf(id);
  const at = all.findIndex((e) => e.type === "rate_limit_event" && e.rate_limit_info.isUsingOverage);
  expect(at).toBeGreaterThanOrEqual(0);
  return all.slice(at + 1).filter((e) => e.type === "assistant");
};
const CREDIT_OFF = (saved: any) => { saved.extraCredit = false; };
const ONE = (saved: any) => { for (const a of saved.accounts) a.ready = false; };
const RESTS = /You've hit your (session|weekly|usage|opus) limit · resets/;

describe("Use extra credit", () => {
  test("a list saved before the switch reads as on; the change is saved at once and stays after a restart; only the user makes it", async () => {
    await fresh();
    expect("extraCredit" in JSON.parse(readFileSync(listFile(), "utf8"))).toBe(false);
    const before = await accounts();
    expect(before).toMatchObject({ credit: true, auto: true });
    expect((await d.api("POST", "/api/claude-signin/accounts/credit", { on: false }, { "x-ckanban-run": `${SLUG}/t_x` })).status).toBe(403);
    expect((await change("credit", {})).status).toBe(400);
    expect((await change("credit", { on: false })).data).toMatchObject({ credit: false, auto: true });
    d.kill();
    await d.exited();
    await d.respawn();
    const after = await accounts();
    expect(after.credit).toBe(false);
    expect(after.accounts.map((a: any) => [a.id, a.email, a.signedIn])).toEqual(before.accounts.map((a: any) => [a.id, a.email, a.signedIn]));
    expect((await change("credit", { on: true })).data.credit).toBe(true);
  }, 60_000);

  test("on: a run past the limit works on, as before", async () => {
    await fresh();
    credit(main());
    const id = await ticket("Works on");
    await settled(d, SLUG, id, (x) => x.outcome === "done");
    expect(folders(runsOf(id))).toEqual(["main"]);
    expect(workOnCredit(id).length).toBeGreaterThan(0);
  }, 60_000);

  test("off, one account: the run stops and rests until the event's reset, new work doesn't start, and it carries on after", async () => {
    await fresh((x) => { CREDIT_OFF(x); ONE(x); });
    const reset = inSeconds(25);
    credit(main(), reset);
    const id = await ticket("Stops at the limit");
    const v = await settled(d, SLUG, id, (x) => x.outcome === "limit");
    expect(v.limit).toMatchObject({ auto: true, resetAt: new Date(reset * 1000).toISOString() });
    expect(v.error).toMatch(RESTS);
    expect(workOnCredit(id)).toEqual([]);
    expect((await row("default")).fullUntil).toBe(new Date(reset * 1000).toISOString());

    // Known to be full: this one waits in Ready without reaching Claude, and starts once the limit is over.
    const tag = s.set("later", [{ summary: "Done after the reset." }]);
    const next = await ticket("Waits without starting", `x ${tag}`);
    await until(() => Date.now() > reset * 1000 - 3000, 40_000, "just before the reset");
    expect(runsOf(next)).toEqual([]);
    // Held in Ready it starts at once; held as its run began (the board's kept view of Claude was older) it rests like
    // any limit: a minute after the reset, at the watcher's next pass.
    await until(async () => (await view(d, SLUG, next)).outcome === "done", 120_000, "the work after the reset");
    expect(runsOf(next)[0].prompt).toContain("Waits without starting");
    await d.api("PATCH", T(id), { status: "backlog" });
  }, 180_000);

  test("off, a second free account: the same conversation goes on there; with Switch by itself off it rests", async () => {
    await fresh(CREDIT_OFF);
    credit(main());
    const id = await ticket("Moves off the credit");
    const v = await settled(d, SLUG, id, (x) => x.outcome === "done");
    const runs = runsOf(id);
    expect(folders(runs)).toEqual(["main", "second"]);
    expect(session(runs[1])).toBe(session(runs[0]));
    expect(eventsOf(id).filter((e) => e.type === "assistant" && JSON.stringify(e).includes("on extra credit"))).toEqual([]);
    expect(accountLines(v).map((n: any) => LINE.test(n.text))).toEqual([true]);

    await fresh((x) => { CREDIT_OFF(x); x.auto = false; });
    const reset = inSeconds(3000);
    credit(main(), reset);
    const rests = await ticket("Rests on its account");
    expect((await settled(d, SLUG, rests, (x) => x.outcome === "limit")).limit.resetAt).toBe(new Date(reset * 1000).toISOString());
    expect(folders(runsOf(rests))).toEqual(["main"]);
    await d.api("PATCH", T(rests), { status: "backlog" });
  }, 90_000);

  test("off: a limit of one model holds back only that model", async () => {
    await fresh((x) => { CREDIT_OFF(x); ONE(x); });
    const reset = inSeconds(25);
    credit(main(), reset, "seven_day_opus");
    const opus = await ticket("On Opus", "", { model: "opus" });
    await settled(d, SLUG, opus, (x) => x.outcome === "limit");
    rmSync(join(main(), ".fake-credit"));
    const again = await ticket("On Opus too", "The words of its description.", { model: "opus" });
    const rests = await settled(d, SLUG, again, (x) => x.outcome === "limit");
    expect(rests.limit).toMatchObject({ auto: true, resetAt: new Date(reset * 1000).toISOString() });
    expect(runsOf(again)).toEqual([]);
    const other = await ticket("On Sonnet", "", { model: "sonnet" });
    await settled(d, SLUG, other, (x) => x.outcome === "done");
    await d.api("PATCH", T(opus), { status: "backlog" });
    // It never reached Claude: when it carries on, Claude gets the whole ticket, not a bare "continue".
    await until(async () => (await view(d, SLUG, again)).outcome === "done", 120_000, "the work after the reset");
    expect(runsOf(again)[0].prompt).toContain("The words of its description.");
  }, 180_000);

  test("off: a limit of the default model holds work that names none, and a message after it gets the ticket along", async () => {
    await fresh((x) => { CREDIT_OFF(x); ONE(x); });
    writeFileSync(join(main(), ".fake-model"), "claude-opus-5-6");
    const reset = inSeconds(20);
    credit(main(), reset, "seven_day_opus");
    const first = await ticket("On the default");
    await settled(d, SLUG, first, (x) => x.outcome === "limit");
    rmSync(join(main(), ".fake-credit"));
    const held = await ticket("Held on the default", "The words of its description.");
    await settled(d, SLUG, held, (x) => x.outcome === "limit");
    expect(runsOf(held)).toEqual([]);
    // It isn't to carry on by itself; the user writes once the limit is over.
    expect((await d.api("POST", `${T(held)}/limit`, { auto: false })).status).toBe(200);
    await until(() => Date.now() > (reset + 62) * 1000, 90_000, "after the reset");
    expect(runsOf(held)).toEqual([]);
    expect((await d.api("POST", `${T(held)}/chat`, { text: "And hurry, please." })).status).toBeLessThan(300);
    await until(async () => (await view(d, SLUG, held)).outcome === "done", 30_000, "the work");
    expect(runsOf(held)[0].prompt).toContain("The words of its description.");
    expect((await view(d, SLUG, held)).queued ?? []).toEqual([]);
    await d.api("PATCH", T(first), { status: "backlog" });
  }, 180_000);

  test("off: a small job stops too, and the next one isn't asked at all", async () => {
    await fresh((x) => { CREDIT_OFF(x); ONE(x); });
    const tag = s.set("small", [{ text: "A long answer about credit. ".repeat(30) }]);
    const id = await ticket("Explain the credit", `x ${tag}`);
    await settled(d, SLUG, id, (x) => x.outcome === "done");
    const reply = (await conversation(id)).findLast((e: any) => e.role === "assistant" && e.kind === "text");
    smallJobsToo(true);
    credit(main());
    const r = await d.api("POST", `${T(id)}/simplify`, { uuid: reply.uuid });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(r.data)).toMatch(/limit/);
    const before = calls().filter((x) => x.side).length;
    expect(before).toBeGreaterThan(0);
    expect((await d.api("POST", `${T(id)}/simplify`, { uuid: reply.uuid })).status).toBeGreaterThanOrEqual(400);
    expect(calls().filter((x) => x.side)).toHaveLength(before);
  }, 60_000);

  test("turned off while a run is on extra credit: that run stops at its next step", async () => {
    await fresh(ONE);
    credit(main());
    const id = await ticket("Caught in the middle");
    await until(() => existsSync(join(d.home, "profiles", SLUG, "tickets", id, "activity.jsonl")) && eventsOf(id).some((e) => e.type === "rate_limit_event"), 20_000, "the credit event");
    expect((await change("credit", { on: false })).status).toBe(200);
    await settled(d, SLUG, id, (x) => x.outcome === "limit");
    await d.api("PATCH", T(id), { status: "backlog" });
  }, 60_000);
});

test("Remove stops a sign-in still open for that account: a code pasted later doesn't bring it back", async () => {
  await fresh((saved) => { for (const a of saved.accounts) a.ready = false; });
  const id = second.split("/").at(-1)!;
  const start = await user("POST", "/api/claude-signin/start", { account: id });
  expect(start.data.login.state).toBe("waiting");
  // Another device removes it meanwhile.
  expect((await change("remove", { id })).status).toBe(200);
  expect((await user("POST", "/api/claude-signin/paste", { id: start.data.login.id, code: "good:second@example.com#state" })).status).toBe(409);
  await Bun.sleep(500);
  expect((await accounts()).accounts.map((a: any) => a.id)).toEqual(["default"]);
  expect(existsSync(second)).toBe(false);
  // Back for the test below.
  expect(await signIn("new", "second@example.com")).toMatchObject({ state: "done" });
  second = join(d.home, "claude-accounts", (await accounts()).accounts[1].id);
}, 60_000);

test("Remove takes only the account's own folder: everything it shares stays as it was", async () => {
  await fresh();
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [`${join(dir, e.name)}: ${readFileSync(join(dir, e.name), "utf8")}`])).sort();
  const before = files(main());
  expect(before.some((f) => f.includes("SKILL.md")) && before.some((f) => f.includes("/projects/"))).toBe(true);
  const id = second.split("/").at(-1);
  await change("choose", { id });
  const v = await change("remove", { id });
  expect(v.status).toBe(200);
  expect(v.data.accounts.map((a: any) => [a.id, a.chosen, a.inUse])).toEqual([["default", true, true]]);
  expect(existsSync(second)).toBe(false);
  expect(files(main())).toEqual(before);
}, 60_000);
