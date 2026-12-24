// Outside-in contract: a board's browser list is a hard limit (contracts/api.md "Browsers and devices"). A board with
// a list may use exactly what it lists; a board with no list only the default board browser (Everyday), never the
// user's own Chromes. Saving a ticket's or schedule's pick outside the list is refused (web API and MCP alike); a run
// whose picks all fall outside it gets no browser and the card says why; take_devices and a browser's claim are
// refused for a board whose list doesn't have the browser. No real Chrome or AI starts: stubs and fakes.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { type Mcp, startMcp } from "./mcp";
import { asUser, MANY_USER_REQUESTS_MS } from "./user-browser";

let d: Daemon;
let wa = "";
const KANBAN = "kanban";
const FATT = "fatt";
const RUN = "x-ckanban-run";
const SEEN = "2026-11-01T10:00:00.000Z";
const CHROMES = {
  browsers: [{ deviceId: "dev-work-1", name: "Work", label: "Browser 1", osPlatform: "mac", firstSeenAt: SEEN, lastSeenAt: SEEN, hint: null }],
  listedAt: SEEN,
  connected: ["dev-work-1"],
};
const refusal = (picked: string, board: string, can: string) =>
  `"${picked}" isn't on the ${board} board's browser list (it can use: ${can}). Change the list in the Browsers window, under Browsers each board uses.`;

/** The board's own check of how full a chat is, after each run, waits while this file is away (FAKE_CONTEXT_GATE). */
const gateDir = mkdtempSync(join(tmpdir(), "ck-contract-gate-"));
const gate = join(gateDir, "open");

beforeAll(async () => {
  writeFileSync(gate, "");
  d = await startDaemon({ fakeMode: "slow", env: { FAKE_ENV_KEYS: "CKANBAN_TICKET", FAKE_CONTEXT_GATE: gate }, before: ({ home }) => writeFileSync(join(home, "browsers.json"), JSON.stringify(CHROMES, null, 2)) });
  expect((await d.api("POST", "/api/profiles", { name: "Kanban", path: d.project })).status).toBe(201);
  const fattFolder = join(d.home, "..", "fatt-folder");
  mkdirSync(fattFolder, { recursive: true });
  expect((await d.api("POST", "/api/profiles", { name: "Fatt", path: fattFolder })).status).toBe(201);
  await until(async () => (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.length === 1, 15_000, "the Everyday browser");
  const added = await user("POST", "/api/board-browsers", { name: "Fatt WhatsApp" });
  expect(added.status).toBe(200);
  wa = added.data.added;
  expect((await user("PATCH", "/api/board-browsers", { ownChrome: true })).status).toBe(200);
  // Fatt lists its WhatsApp browser and the user's Chrome "Work"; Kanban has no list.
  expect((await user("PATCH", `/api/profiles/${FATT}`, { browsers: [{ kind: "board", id: wa }, { kind: "chrome", id: "dev-work-1" }] })).status).toBe(200);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(gateDir, { recursive: true, force: true });
}, 30_000);

const user = (method: string, path: string, body?: unknown) => asUser(d.url, method, path, body);
const T = (slug: string, id = "") => `/api/profiles/${slug}/tickets${id ? `/${id}` : ""}`;
const ticket = async (slug: string, title: string, extra: Record<string, unknown> = {}) => {
  const r = await d.api("POST", T(slug), { title, body: "x", ...extra });
  expect(r.status).toBe(201);
  return r.data.id as string;
};
const calls = () => (existsSync(d.env.FAKE_ARGS_FILE) ? readFileSync(d.env.FAKE_ARGS_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const servers = (c: any): Record<string, any> => {
  const i = c.args.indexOf("--mcp-config");
  return i < 0 ? {} : JSON.parse(c.args[i + 1]).mcpServers ?? {};
};
const browserKeys = (c: any) => Object.keys(servers(c)).filter((k) => k.startsWith("browser-")).sort();
/**
 * Starts a run on the ticket and gives the run's own Claude call (the fake then sleeps until stopped). `first`: what
 * happens right before the message is sent.
 */
async function runOf(slug: string, id: string, first?: () => Promise<unknown>) {
  const sent = calls().length;
  await first?.();
  expect((await d.api("POST", `${T(slug, id)}/chat`, { text: "go" })).status).toBe(202);
  return until(() => calls().slice(sent).find((c: any) => !c.side && c.env?.CKANBAN_TICKET === `${slug}/${id}`) ?? null, 15_000, "the run's Claude");
}
async function stopRun(slug: string, id: string) {
  expect((await d.api("POST", `${T(slug, id)}/stop`, {})).status).toBe(200);
  await until(async () => (await d.api("GET", T(slug, id))).data.running === false, 15_000, "the run to end");
}

test("a ticket's pick outside its board's list is refused by name; inside it is saved", async () => {
  const t = await ticket(KANBAN, "Pick");
  const board = await user("PATCH", T(KANBAN, t), { browsers: [{ kind: "board", id: wa }] });
  expect(board.status).toBe(400);
  expect(board.data.error).toBe(refusal("Fatt WhatsApp", "Kanban", "Everyday"));
  // The user's own Chrome, by list or by the old single setting, and "Ask each time": not on a board with no list.
  const own = await user("PATCH", T(KANBAN, t), { browsers: [{ kind: "chrome", id: "dev-work-1" }] });
  expect(own.status).toBe(400);
  expect(own.data.error).toBe(refusal("Work", "Kanban", "Everyday"));
  expect((await user("PATCH", T(KANBAN, t), { chrome: "dev-work-1" })).data.error).toBe(refusal("Work", "Kanban", "Everyday"));
  expect((await user("PATCH", T(KANBAN, t), { browsers: [{ kind: "ask" }] })).data.error).toBe(refusal("Ask each time", "Kanban", "Everyday"));
  expect((await d.api("GET", T(KANBAN, t))).data.browsers ?? null).toBeNull();
  // Inside the list, and "any board browser" (the board's list), are saved.
  expect((await user("PATCH", T(KANBAN, t), { browsers: [{ kind: "board", id: "everyday" }] })).status).toBe(200);
  expect((await user("PATCH", T(KANBAN, t), { browsers: [{ kind: "any" }] })).status).toBe(200);
  const f = await ticket(FATT, "Pick on Fatt");
  expect((await user("PATCH", T(FATT, f), { browsers: [{ kind: "board", id: wa }, { kind: "chrome", id: "dev-work-1" }] })).status).toBe(200);
  const outside = await user("PATCH", T(FATT, f), { browsers: [{ kind: "board", id: "everyday" }] });
  expect(outside.data.error).toBe(refusal("Everyday", "Fatt", "Fatt WhatsApp, Work"));
  // The Browsers window: each board's allowed set.
  const boards = (await d.api("GET", "/api/board-browsers")).data.boards;
  expect(boards.find((b: any) => b.slug === KANBAN)).toMatchObject({ allowed: [{ kind: "board", id: "everyday" }], missing: [] });
  expect(boards.find((b: any) => b.slug === FATT).allowed).toEqual([{ kind: "board", id: wa }, { kind: "chrome", id: "dev-work-1" }]);
}, MANY_USER_REQUESTS_MS);

test("MCP: a schedule's pick outside its board's list is refused; a run can't change a board's list", async () => {
  const host = await ticket(KANBAN, "Host");
  const run: Mcp = await startMcp(d, { env: { MCP_TOOL_TIMEOUT: "6000", CKANBAN_TICKET: `${KANBAN}/${host}` } });
  try {
    const refused = await run.call("create_schedule", { name: "Post", title: "Post {date}", body: "x", cron: "0 3 * * *", chrome: "dev-work-1" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(refusal("Work", "Kanban", "Everyday"));
    const ok = await run.call("create_schedule", { name: "Post", title: "Post {date}", body: "x", cron: "0 3 * * *" });
    expect(ok.isError).toBe(false);
    const id = ok.text.match(/^Created schedule (\w+)/)![1];
    const upd = await run.call("update_schedule", { id, chrome: "dev-work-1" });
    expect(upd.isError).toBe(true);
    expect(upd.text).toContain(refusal("Work", "Kanban", "Everyday"));
  } finally {
    await run.close();
  }
  // A run's request to change a board's list is refused (only the user picks it).
  const byRun = await d.api("PATCH", `/api/profiles/${KANBAN}`, { browsers: [{ kind: "board", id: wa }] }, { [RUN]: `${KANBAN}/${host}` });
  expect(byRun.status).toBe(403);
  // The old single `chrome` field rewrites the list too: a plain program (no user, no run header) is refused, for a
  // board and for a ticket, and nothing changes.
  for (const chrome of ["ask", "dev-work-1", null]) {
    expect((await d.api("PATCH", `/api/profiles/${KANBAN}`, { chrome })).status).toBe(403);
    expect((await d.api("PATCH", T(KANBAN, host), { chrome })).status).toBe(403);
  }
  const kb = (await d.api("GET", "/api/board-browsers")).data.boards.find((b: any) => b.slug === KANBAN);
  expect([kb.browsers, kb.chrome]).toEqual([null, null]);
}, MANY_USER_REQUESTS_MS);

test("run start: an inherited pick outside the list is dropped; the run gets no browser and the card says why", async () => {
  // Saved while the list had them; then the user takes them off Kanban's list.
  expect((await user("PATCH", `/api/profiles/${KANBAN}`, { browsers: [{ kind: "board", id: wa }, { kind: "chrome", id: "dev-work-1" }] })).status).toBe(200);
  const parent = await ticket(KANBAN, "Parent");
  expect((await user("PATCH", T(KANBAN, parent), { browsers: [{ kind: "board", id: wa }] })).status).toBe(200);
  const own = await ticket(KANBAN, "Own Chrome");
  expect((await user("PATCH", T(KANBAN, own), { browsers: [{ kind: "chrome", id: "dev-work-1" }] })).status).toBe(200);
  expect((await user("PATCH", `/api/profiles/${KANBAN}`, { browsers: null })).status).toBe(200);
  // A task under it (its parent written into its file, as a plan's step has it).
  const child = await ticket(KANBAN, "Child");
  const file = join(d.home, "profiles", KANBAN, "tickets", child, "ticket.md");
  writeFileSync(file, readFileSync(file, "utf8").replace(/^---\n/, `---\nparentId: ${parent}\n`));
  await until(async () => (await d.api("GET", T(KANBAN, child))).data.parentId === parent || null, 10_000, "the child's parent");

  const c = await runOf(KANBAN, child);
  expect(browserKeys(c)).toEqual([]);
  expect(c.args).toContain("--no-chrome");
  const why = refusal("Fatt WhatsApp", "Kanban", "Everyday");
  expect(c.args[c.args.indexOf("--append-system-prompt") + 1]).toContain(`This run has no browser: ${why}`);
  expect(JSON.stringify(c.args)).not.toContain(wa === "" ? "?" : `browser-${wa}`);
  expect((await d.api("GET", T(KANBAN, child))).data.notice).toBe(`This run has no browser: ${why}`);
  await stopRun(KANBAN, child);

  // The user's own Chrome outside the list: no Claude in Chrome, no device named.
  const o = await runOf(KANBAN, own);
  expect(o.args).toContain("--no-chrome");
  expect(JSON.stringify(o.args)).not.toContain("dev-work-1");
  expect((await d.api("GET", T(KANBAN, own))).data.notice).toBe(`This run has no browser: ${refusal("Work", "Kanban", "Everyday")}`);
  await stopRun(KANBAN, own);
  // The user puts that Chrome back on the list: the next run has it, and the old notice goes.
  expect((await user("PATCH", `/api/profiles/${KANBAN}`, { browsers: [{ kind: "chrome", id: "dev-work-1" }] })).status).toBe(200);
  const again = await runOf(KANBAN, own);
  expect(again.args).not.toContain("--no-chrome");
  expect((await d.api("GET", T(KANBAN, own))).data.notice ?? null).toBeNull();
  await stopRun(KANBAN, own);
  expect((await user("PATCH", `/api/profiles/${KANBAN}`, { browsers: null })).status).toBe(200);

  // Nothing picked on a board with no list: the default board browser alone.
  const plain = await ticket(KANBAN, "Plain");
  const p = await runOf(KANBAN, plain);
  expect(browserKeys(p)).toEqual(["browser-everyday"]);
  expect(p.args).toContain("--no-chrome");
  await stopRun(KANBAN, plain);
}, MANY_USER_REQUESTS_MS);

test("the last run's chat check starting late isn't taken for the next run, whose notice is gone", async () => {
  // After a run the board checks how full its chat is (`claude -p /context`, the same ticket in its environment). On a
  // busy Mac that check can start only when the next message is sent, before the new run cleared the old notice.
  const list = async (browsers: unknown) => expect((await user("PATCH", `/api/profiles/${KANBAN}`, { browsers })).status).toBe(200);
  await list([{ kind: "chrome", id: "dev-work-1" }]);
  const t = await ticket(KANBAN, "Late check");
  expect((await user("PATCH", T(KANBAN, t), { browsers: [{ kind: "chrome", id: "dev-work-1" }] })).status).toBe(200);
  await list(null);
  try {
    const c1 = await runOf(KANBAN, t);
    expect((await d.api("GET", T(KANBAN, t))).data.notice).toBe(`This run has no browser: ${refusal("Work", "Kanban", "Everyday")}`);
    // Only a chat that was saved is checked.
    const saved = `${c1.args[c1.args.indexOf("--session-id") + 1]}.jsonl`;
    await until(() => readdirSync(d.env.CLAUDE_CONFIG_DIR, { recursive: true }).some((f) => String(f).endsWith(saved)), 15_000, "the chat to be saved");
    rmSync(gate);
    await stopRun(KANBAN, t);
    await until(() => existsSync(`${gate}.waiting`) || null, 15_000, "the chat check to start");
    await list([{ kind: "chrome", id: "dev-work-1" }]);
    const before = calls().length;
    const c = await runOf(KANBAN, t, async () => {
      writeFileSync(gate, "");
      await until(() => calls().slice(before).find((x: any) => x.args.includes("/context") && x.env?.CKANBAN_TICKET === `${KANBAN}/${t}`) ?? null, 15_000, "the late chat check");
    });
    expect((await d.api("GET", T(KANBAN, t))).data.notice ?? null).toBeNull();
    expect(c.args).not.toContain("/context");
    expect(c.args).not.toContain("--no-chrome");
    await stopRun(KANBAN, t);
  } finally {
    writeFileSync(gate, "");
    await list(null);
  }
}, MANY_USER_REQUESTS_MS);

test("take_devices and claim: a browser off the run's board list is refused", async () => {
  const k = await ticket(KANBAN, "Take");
  const take = await d.api("POST", `${T(KANBAN, k)}/devices`, { action: "take", names: [wa], waitMs: 0 }, { [RUN]: `${KANBAN}/${k}` });
  expect(take.status).toBe(403);
  expect(take.data.error).toBe(refusal("Fatt WhatsApp", "Kanban", "Everyday"));
  // However the name is written (a "a,b" string, other case, spaces), the device queue's own reading is checked.
  for (const names of [wa, wa.toUpperCase(), [` ${wa} `], [wa.toUpperCase()], `everyday,${wa}`]) {
    const r = await d.api("POST", `${T(KANBAN, k)}/devices`, { action: "take", names, waitMs: 0 }, { [RUN]: `${KANBAN}/${k}` });
    expect([JSON.stringify(names), r.status]).toEqual([JSON.stringify(names), 403]);
  }
  expect((await d.api("GET", "/api/devices")).data.find((x: any) => x.name === wa)?.using ?? []).toEqual([]);

  // A Fatt run is given its WhatsApp browser; once the user takes it off Fatt's list, its claim is refused.
  const f = await ticket(FATT, "Claim");
  const c = await runOf(FATT, f);
  const tool: string[] = servers(c)[`browser-${wa}`].args;
  const secret = tool[tool.indexOf("--claim") + 1];
  expect((await user("PATCH", `/api/profiles/${FATT}`, { browsers: [{ kind: "chrome", id: "dev-work-1" }] })).status).toBe(200);
  const claim = await d.api("POST", `/api/board-browsers/${wa}/claim`, { token: secret });
  expect(claim.status).toBe(403);
  expect(claim.data.error).toBe(refusal("Fatt WhatsApp", "Fatt", "Work"));
  await stopRun(FATT, f);
}, MANY_USER_REQUESTS_MS);

test("the list of shared devices leaves out a shared board browser's name, and a run that asks for it still gets it", async () => {
  // An AI once took "chrome-everyday": the name was saved, though that browser gives every task its own tabs.
  const names = ["chrome-everyday", `chrome-${wa}`, "chrome-rednote", "chrome-kanban", "everyday-phone"];
  for (const name of names) expect((await d.api("POST", "/api/devices", { name })).status).toBe(200);
  const t = await ticket(KANBAN, "Devices", { status: "review" });
  const listed = async () => {
    const c = await runOf(KANBAN, t);
    const system = c.args[c.args.indexOf("--append-system-prompt") + 1] as string;
    return system.split("\n").filter((l) => l.endsWith("(one ticket at a time)")).map((l) => l.slice(2).split(" ")[0]);
  };
  // Shared: left out. One task at a time (WhatsApp), and names of no board browser: listed.
  expect(await listed()).toEqual(names.slice(1));
  const run = { [RUN]: `${KANBAN}/${t}` };
  const take = await d.api("POST", `${T(KANBAN, t)}/devices`, { action: "take", names: ["chrome-everyday"], waitMs: 0 }, run);
  expect(take.status).toBe(200);
  const saved = (await d.api("GET", "/api/devices")).data;
  expect(saved.map((x: any) => x.name)).toEqual(expect.arrayContaining(names));
  expect(saved.find((x: any) => x.name === "chrome-everyday").using.map((u: any) => u.id)).toEqual([t]);
  await stopRun(KANBAN, t);
  // Set to one task at a time, it is on the list again.
  expect((await user("PATCH", "/api/board-browsers/everyday", { sharing: "single" })).status).toBe(200);
  expect(await listed()).toEqual(names);
  await stopRun(KANBAN, t);
  expect((await user("PATCH", "/api/board-browsers/everyday", { sharing: "shared" })).status).toBe(200);
}, MANY_USER_REQUESTS_MS);
