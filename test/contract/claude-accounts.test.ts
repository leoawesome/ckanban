// Outside-in contract: several Claude accounts (`/api/claude-signin/accounts*`, contracts/api.md after "Claude's
// sign-in"). With one account nothing changes; once B is added and made active, a ticket run gets B's folder as
// CLAUDE_CONFIG_DIR while a ticket set to use the user's own Chrome stays on A (Chrome's account) and gets the run's environment as
// before. Changes are for the user only (the owner's phone stands in for the user, as in claude-signin.test.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";
import { Scripts, scriptDir, settled, view } from "./runs";

let d: Daemon;
const s = new Scripts(scriptDir(mkdtempSync(join(tmpdir(), "ck-contract-accounts-"))));
const SLUG = "accounts";
// The user's own Chrome, picked on a ticket: only such a ticket stays on Chrome's account.
const CHROME_PICK = { kind: "chrome", id: "dev-work-1" };

beforeAll(async () => {
  d = await startDaemon({
    env: { FAKE_ENV_KEYS: "CLAUDE_CONFIG_DIR", FAKE_ENV_PREFIXES: "CKANBAN_TICKET", FAKE_SCRIPT_DIR: s.dir },
    before: ({ home }) => {
      writeRemoteJson(home, true);
      // One Chrome a run listed earlier (browsers.json), for the tickets that pick it.
      const seen = "2026-11-01T10:00:00.000Z";
      const chromes = { browsers: [{ deviceId: CHROME_PICK.id, name: "Work", label: "Browser 1", osPlatform: "mac", firstSeenAt: seen, lastSeenAt: seen, hint: null }], listedAt: seen, connected: [CHROME_PICK.id] };
      writeFileSync(join(home, "browsers.json"), JSON.stringify(chromes, null, 2));
    },
  });
  expect((await d.api("POST", "/api/profiles", { name: "Accounts", path: d.project })).status).toBe(201);
  // These runs are about Claude in Chrome's account: the board picks the user's own Chrome ("ask"), so its Claude
  // runs keep Claude in Chrome (a run on the board's own browsers needs none and could use any account). Its list also
  // names the Chrome the tickets pick: a board's browser list is a hard limit for ticket picks.
  await until(async () => (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.length === 1, 15_000, "the one-time browser setup");
  expect((await phone(d, "PATCH", "/api/board-browsers", { ownChrome: true })).status).toBe(200);
  expect((await phone(d, "PATCH", `/api/profiles/${SLUG}`, { browsers: [{ kind: "ask" }, CHROME_PICK] })).status).toBe(200);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const calls = (): any[] => (existsSync(d.env.FAKE_ARGS_FILE) ? readJsonl(d.env.FAKE_ARGS_FILE) : []);
// Runs only: not side calls such as the context check (`-p /context --output-format json`).
const runsOf = (id: string) => calls().filter((c) => !c.side && c.args.includes("--input-format") && (c.env?.CKANBAN_TICKET ?? "").endsWith(`/${id}`));
const runOf = (id: string) => runsOf(id).at(-1);
const saved = () => JSON.parse(readFileSync(join(d.home, "claude-accounts.json"), "utf8"));

async function runTicket(title: string, body = "", more: Record<string, unknown> = {}): Promise<any> {
  // A browser pick is the user's own change (PATCH), made before the ticket is ready to run.
  const { browsers, ...rest } = more;
  const r = await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title, body, mode: "auto", status: browsers ? "backlog" : "ready", ...rest });
  expect(r.status).toBe(201);
  const id = r.data.id;
  if (browsers) {
    const p = await phone(d, "PATCH", `/api/profiles/${SLUG}/tickets/${id}`, { browsers, status: "ready" });
    expect(p.status).toBe(200);
  }
  await until(() => runOf(id), 30_000, `a run of ${title}`);
  return { id, call: runOf(id) };
}

test("one account: the list is A alone and runs get no folder of ours", async () => {
  const r = await d.api("GET", "/api/claude-signin/accounts");
  expect(r.status).toBe(200);
  expect(r.data).toMatchObject({ active: "default", chrome: "default", home: "default", auto: true });
  expect(r.data.accounts.map((a: any) => a.name)).toEqual(["A"]);
  const { id, call } = await runTicket("Fix a typo");
  expect(call.env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
  const t = await view(d, SLUG, id);
  expect(t.claudeAccount ?? null).toBeNull();
});

test("adding and switching are for the user only", async () => {
  for (const sub of ["add", "active", "chrome", "remove"]) {
    const r = await d.api("POST", `/api/claude-signin/accounts/${sub}`, { id: "default" });
    expect(r.status).toBe(403);
  }
});

test("add B, make it active: plain runs use B's folder, Chrome runs stay on A", async () => {
  const add = await phone(d, "POST", "/api/claude-signin/accounts/add", {});
  expect(add.status).toBe(200);
  expect(add.data.added).toBe("b");
  const folder = join(d.home, "claude-accounts", "b");
  // History is shared with A's folder, nothing copied.
  expect(lstatSync(join(folder, "projects")).isSymbolicLink()).toBe(true);
  expect(JSON.parse(readFileSync(join(folder, ".claude.json"), "utf8")).hasCompletedOnboarding).toBe(true);

  expect((await phone(d, "POST", "/api/claude-signin/accounts/active", { id: "zz" })).status).toBe(404);
  const use = await phone(d, "POST", "/api/claude-signin/accounts/active", { id: "b" });
  expect(use.status).toBe(200);
  expect(use.data).toMatchObject({ active: "b", chrome: "default" });

  const plain = await runTicket("Refactor the parser");
  expect(plain.call.env.CLAUDE_CONFIG_DIR).toBe(folder);
  expect(plain.call.args).toContain("--no-chrome");
  await until(async () => (await view(d, SLUG, plain.id)).claudeAccount?.name === "B" || null);
  expect((await view(d, SLUG, plain.id)).claudeAccount).toEqual({ id: "b", name: "B", chrome: false });

  const chrome = await runTicket("X replies", "Post the replies in Chrome.", { browsers: [CHROME_PICK] });
  expect(chrome.call.env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
  await until(async () => (await view(d, SLUG, chrome.id)).claudeAccount?.name === "A" || null);
  expect((await view(d, SLUG, chrome.id)).claudeAccount).toEqual({ id: "default", name: "A", chrome: true, chromeWhy: "browser" });

  // Only a Chrome pick counts: not its text, a chrome tag or a Chrome device it needs.
  const text = await runTicket("Inbox", "Post the replies in Chrome: select_browser with its deviceId.");
  expect(text.call.env.CLAUDE_CONFIG_DIR).toBe(folder);
  expect(text.call.args).toContain("--no-chrome");
  const tagged = await runTicket("Dashboard check", "", { tags: ["chrome"], needs: ["chrome-personal"] });
  expect(tagged.call.env.CLAUDE_CONFIG_DIR).toBe(folder);
});

// The fake `claude` hits the usage limit on the first run (FAKE_MODE limit's message), then finishes. The test daemon
// never reads the Keychain (CKANBAN_NO_KEYCHAIN), so B is signed in exactly when its folder has a credentials file.
let waiting = "";

test("A runs out and B is signed out: nothing switches, the run waits for A's reset", async () => {
  expect((await phone(d, "POST", "/api/claude-signin/accounts/active", { id: "default" })).data.active).toBe("default");
  const tag = s.set("out-a", [{ mode: "limit" }, { summary: "Carried on." }]);
  const { id } = await runTicket("Long refactor", `x ${tag}`);
  const v = await settled(d, SLUG, id, (x) => x.outcome === "limit");
  expect(v.limit.account).toBe("default");
  expect(v.accountSwap ?? null).toBeNull();
  expect(runsOf(id)).toHaveLength(1);
  expect(saved()).toMatchObject({ active: "default", home: "default" });
  expect(typeof saved().out.default).toBe("number");
  // "Continue on B" is offered for any wait on A, but B can't take it while signed out.
  const r = await d.api("POST", `/api/profiles/${SLUG}/tickets/${id}/limit`, { action: "run-without-chrome" });
  expect(r.status).toBe(409);
  expect(r.data.error).toMatch(/no other Claude account/);
  waiting = id;
}, 30_000);

test("with B signed in, a run cut off on A carries on with B in the same conversation", async () => {
  const folder = join(d.home, "claude-accounts", "b");
  writeFileSync(join(folder, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "x" } }));
  const tag = s.set("swap", [{ mode: "limit" }, { summary: "Carried on." }]);
  const { id } = await runTicket("Another refactor", `x ${tag}`);
  await until(() => runsOf(id).length === 2 || null, 30_000, "the carry-on run");
  const [first, second] = runsOf(id);
  expect(first.env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
  expect(second.env.CLAUDE_CONFIG_DIR).toBe(folder);
  const v = await settled(d, SLUG, id, (x) => x.outcome !== "limit" && x.claudeAccount?.name === "B");
  expect(v.claudeAccount).toEqual({ id: "b", name: "B", chrome: false });
  expect(saved()).toMatchObject({ active: "b", home: "default" });
  // The ticket left waiting on A carries on with B at the limit watcher's next pass (every 30 s).
  await until(() => runsOf(waiting).length === 2 || null, 45_000, "the waiting ticket carried on");
  expect(runOf(waiting).env.CLAUDE_CONFIG_DIR).toBe(folder);
}, 60_000);

// Only a Chrome pick keeps a ticket on Chrome's account (contracts/api.md, Claude accounts). A is in use again here
// (A is still marked out from above: runs on it go on, the fake doesn't care).
test("a ticket that ran once without Chrome carries on with B after A runs out", async () => {
  expect((await phone(d, "POST", "/api/claude-signin/accounts/active", { id: "default" })).data.active).toBe("default");
  const folder = join(d.home, "claude-accounts", "b");
  const tag = s.set("ran-plain", [{ summary: "Checked the drafts." }, { mode: "limit" }, { summary: "Carried on." }]);
  // Its text names select_browser, which no longer counts: the first run is a plain one on A (in use).
  const { id } = await runTicket("Check the reply drafts", `Use select_browser if needed. ${tag}`);
  const first = await settled(d, SLUG, id, (x) => x.runCount === 1);
  expect(runOf(id).env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
  expect(first.claudeAccount).toEqual({ id: "default", name: "A", chrome: false });
  expect(typeof first.ranWithoutChrome).toBe("string");
  expect(first.usedChrome ?? null).toBeNull();
  // Nothing says it needs Chrome: the next run (on A, in use) carries on with B when A runs out.
  expect((await d.api("POST", `/api/profiles/${SLUG}/tickets/${id}/chat`, { text: "one more pass" })).status).toBe(202);
  await until(() => runsOf(id).length === 3 || null, 30_000, "the carry-on run on B");
  const [, second, third] = runsOf(id);
  expect(second.env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
  expect(third.env.CLAUDE_CONFIG_DIR).toBe(folder);
  expect(third.args).toContain("--no-chrome");
}, 60_000);

test("a ticket whose run called a Chrome tool carries on with B when A runs out", async () => {
  expect((await phone(d, "POST", "/api/claude-signin/accounts/active", { id: "default" })).data.active).toBe("default");
  const folder = join(d.home, "claude-accounts", "b");
  const tag = s.set("used-chrome", [{ tools: [{ name: "mcp__claude-in-chrome__tabs_context_mcp", input: {} }], mode: "limit" }, { summary: "Ran on B." }]);
  // No Chrome pick: the run starts as a plain one on A (in use) and calls Chrome. That no longer keeps it on A.
  const { id } = await runTicket("Look at the dashboard", `x ${tag}`);
  await until(() => runsOf(id).length === 2 || null, 30_000, "the carry-on run on B");
  expect(runsOf(id)[1].env.CLAUDE_CONFIG_DIR).toBe(folder);
  const v = await settled(d, SLUG, id, (x) => x.outcome !== "limit" && x.claudeAccount?.name === "B");
  expect(v.usedChrome).toBe(true);
  expect(typeof v.usedChromeAt).toBe("string");
  expect(v.claudeAccount).toEqual({ id: "b", name: "B", chrome: false });
}, 60_000);

let chromeTicket = "";

test("a ticket with a Chrome pick waits for A when A runs out", async () => {
  const tag = s.set("chrome-pick", [{ mode: "limit" }, { summary: "Ran on B." }, { summary: "Still on B." }, { summary: "Back on A." }]);
  const { id } = await runTicket("Post the replies", `x ${tag}`, { browsers: [CHROME_PICK] });
  const v = await settled(d, SLUG, id, (x) => x.outcome === "limit");
  expect(v.limit).toMatchObject({ account: "default", chrome: true, chromeWhy: "browser" });
  expect(v.claudeAccount).toMatchObject({ name: "A", chrome: true, chromeWhy: "browser" });
  expect(v.accountSwap ?? null).toBeNull();
  expect(runsOf(id)).toHaveLength(1);
  chromeTicket = id;
}, 30_000);

test("run on B: every later run stays on B without Chrome until Use A again", async () => {
  const id = chromeTicket;
  const folder = join(d.home, "claude-accounts", "b");
  const T = `/api/profiles/${SLUG}/tickets/${id}/limit`;
  // A run can't; the user can.
  expect((await d.api("POST", T, { action: "run-without-chrome" }, { "x-ckanban-run": `${SLUG}/${id}` })).status).toBe(403);
  const r = await d.api("POST", T, { action: "run-without-chrome" });
  expect(r.status).toBe(202);
  expect(r.data.account).toBe("B");
  await until(() => runsOf(id).length === 2 || null, 30_000, "the run on B");
  const run = runOf(id);
  expect(run.env.CLAUDE_CONFIG_DIR).toBe(folder);
  expect(run.args).toContain("--no-chrome");
  const v = await settled(d, SLUG, id, (x) => x.outcome !== "limit");
  expect(v.noChromeRun).toMatchObject({ account: "b", chrome: true });
  expect(v.claudeAccount).toEqual({ id: "b", name: "B", chrome: false });
  // Only for a ticket waiting on a usage limit.
  expect((await d.api("POST", T, { action: "run-without-chrome" })).status).toBe(409);
  // The next message runs on B again, without Chrome, though A is still out.
  expect((await d.api("POST", `/api/profiles/${SLUG}/tickets/${id}/chat`, { text: "one more pass" })).status).toBe(202);
  await until(() => runsOf(id).length === 3 || null, 30_000, "the second run on B");
  expect(runOf(id).env.CLAUDE_CONFIG_DIR).toBe(folder);
  expect(runOf(id).args).toContain("--no-chrome");
  const w = await settled(d, SLUG, id, (x) => x.runCount === 3);
  expect(w.noChromeRun).toMatchObject({ account: "b" });
  // Use A again: the user only; the next run is back on Chrome's account with Claude in Chrome.
  expect((await d.api("POST", T, { action: "use-chrome-account" }, { "x-ckanban-run": `${SLUG}/${id}` })).status).toBe(403);
  const back = await d.api("POST", T, { action: "use-chrome-account" });
  expect(back.status).toBe(200);
  expect(back.data.noChromeRun ?? null).toBeNull();
  expect((await d.api("POST", T, { action: "use-chrome-account" })).status).toBe(409);
  expect((await d.api("POST", `/api/profiles/${SLUG}/tickets/${id}/chat`, { text: "and again" })).status).toBe(202);
  await until(() => runsOf(id).length === 4 || null, 30_000, "the run back on A");
  expect(runOf(id).env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
  expect(runOf(id).args).not.toContain("--no-chrome");
}, 90_000);

test("remove B: off the list, A active again, its folder kept", async () => {
  expect((await phone(d, "POST", "/api/claude-signin/accounts/remove", { id: "default" })).status).toBe(400);
  const r = await phone(d, "POST", "/api/claude-signin/accounts/remove", { id: "b" });
  expect(r.status).toBe(200);
  expect(r.data).toMatchObject({ active: "default", chrome: "default", home: "default", auto: true });
  expect(r.data.accounts).toHaveLength(1);
  expect(existsSync(join(d.home, "claude-accounts", "b", "projects"))).toBe(true);
});
