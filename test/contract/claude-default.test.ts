// Regression coverage for upgrades with a second Claude folder and stale assignments.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";
import { Scripts, scriptDir, settled, view } from "./runs";

let d: Daemon;
const s = new Scripts(scriptDir(mkdtempSync(join(tmpdir(), "ck-contract-accounts-"))));
const SLUG = "accounts";
const CHROME_PICK = { kind: "chrome", id: "dev-work-1" };

const held = "t_20261101_hold";
const resetAt = "2099-01-01T00:00:00.000Z";
const sessionId = "12345678-1234-4234-8234-123456789abc";
beforeAll(async () => {
  d = await startDaemon({
    env: { FAKE_ENV_KEYS: "CLAUDE_CONFIG_DIR", FAKE_ENV_PREFIXES: "CKANBAN_TICKET", FAKE_SCRIPT_DIR: s.dir },
    before: ({ home, project }) => {
      const profile = join(home, "profiles", SLUG);
      mkdirSync(join(profile, "schedules"), {recursive:true});
      const createdAt = new Date().toISOString();
      writeFileSync(join(profile,"profile.json"), JSON.stringify({name:"Accounts",slug:SLUG,path:project,createdAt,baseBranch:""}));
      // Both come along: the AI's own teammate and the board's reader, whose old assignments go on with it.
      writeFileSync(join(home, "huddle-presets.json"), JSON.stringify([{ name: "pip", aiOf: "claude", provider: "claude" }]));
      writeFileSync(join(profile,"huddle-presets.json"), JSON.stringify([{name:"reader",provider:"claude",model:"opus",account:"b",prompt:"Read the notes."}]));
      writeFileSync(join(profile,"schedules","read0001.json"), JSON.stringify({
        id:"read0001", name:"Read", title:"Read", body:"Notes", cron:"0 9 * * *", enabled:false, mode:"auto",
        teammate:"reader", browsers:[CHROME_PICK], account:"b", createdAt
      }));
      const dir = join(profile, "tickets", held);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "ticket.md"), [
        "---", `id: ${held}`, "title: Waiting", "status: ready", "mode: auto", "order: 1",
        `createdAt: "${createdAt}"`, `updatedAt: "${createdAt}"`, "teammate: reader",
        "provider: claude", "conversationProvider: claude", `sessionId: ${sessionId}`, "accountPin: b",
        `browsers: ${JSON.stringify([CHROME_PICK])}`,
        `waitsForAi: ${JSON.stringify({provider:"claude",account:"b",why:"Wait",userSet:true,resetAt})}`,
        "---", "Keep my place.", "",
      ].join("\n"));
      writeRemoteJson(home, true);
      writeFileSync(join(home, "claude-accounts.json"), JSON.stringify({
        accounts: [{id: "default", name: "A"}, {id: "b", name: "B"}], active: "b", chrome: "b", auto: true, out: {}
      }));
      const seen = "2026-11-01T10:00:00.000Z";
      const chromes = { browsers: [{ deviceId: CHROME_PICK.id, name: "Work", label: "Browser 1", osPlatform: "mac", firstSeenAt: seen, lastSeenAt: seen, hint: null }], listedAt: seen, connected: [CHROME_PICK.id] };
      writeFileSync(join(home, "browsers.json"), JSON.stringify(chromes, null, 2));
    },
  });
  await until(() => existsSync(join(d.home,"bots-v1/active/index.json")),45000,"upgraded");
  const people = (await d.api("GET", `/api/profiles/${SLUG}/teammates`)).data;
  expect(people.teammates).toMatchObject([
    { handle: "pip", origin: "claude", runsOn: { ai: "claude" } },
    { handle: "reader", origin: null, runsOn: { ai: "claude", model: "opus" } },
  ]);
  const name = people.teammates[0].botId;
  expect((await d.api("POST", `/api/profiles/${SLUG}/teammates/default`, {name,scope:"board"})).status).toBe(200);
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

test("an old second account is listed as signed out and stays unused until the user signs in to it", async () => {
  const list = (await d.api("GET", "/api/claude-signin/accounts")).data.accounts;
  expect(list.map((a: any) => [a.id, a.signedIn !== false, a.inUse])).toEqual([["default", true, true], ["b", false, false]]);
  expect((await phone(d, "POST", "/api/claude-signin/accounts/choose", { id: "b" })).status).toBe(409);
  expect((await phone(d, "POST", "/api/claude-signin/accounts/active", {id:"default"})).status).toBe(404);
  const { id, call } = await runTicket("Plain ticket");
  expect(call.env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
  expect((await view(d, SLUG, id)).claudeAccount).toBeUndefined();
  expect(saved().active).toBe("b");
}, 45000);

test("a usage limit keeps the Chrome pick and waits without a second launch", async () => {
  const tag = s.set("chrome-pick", [{ mode: "limit" }, { summary: "Unexpected retry" }]);
  const { id, call } = await runTicket("Check Chrome", `x ${tag}`, { browsers: [CHROME_PICK] });
  const v = await settled(d, SLUG, id, (x) => x.outcome === "limit");
  expect(call.env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
  expect(call.args).toContain("--chrome");
  expect(v.browsers).toEqual([CHROME_PICK]);
  expect(v.limit.resetAt).toBeString();
  expect(v.limit.account).toBeUndefined();
  expect(v.limit.chrome).toBeUndefined();
  expect(runsOf(id)).toHaveLength(1);
  expect(saved().out).toEqual({});
}, 45000);

test("an old B schedule and its saved B teammate run on normal Claude with Chrome", async () => {
  const checkWait = async () => {
    const ticket = await view(d, SLUG, held);
    expect(ticket).toMatchObject({
      teammate: "reader", status: "ready", sessionId, conversationProvider: "claude", browsers: [CHROME_PICK],
      waitsForAi: { provider: "claude", userSet: true, resetAt },
    });
    expect(ticket.accountPin).toBeUndefined();
    expect(ticket.waitsForAi.account).toBeUndefined();
    expect(runsOf(held)).toHaveLength(0);
  };
  await checkWait();
  d.kill();
  await d.exited();
  await d.respawn();
  await checkWait();
  expect(saved().active).toBe("b");
  const base = `/api/profiles/${SLUG}/schedules`;
  const old = (await d.api("GET",base)).data.find((x:any) => x.id === "read0001");
  expect(old).toMatchObject({teammate:"reader",enabled:false,browsers:[CHROME_PICK]});
  expect(old.account).toBeUndefined();
  const fired = await d.api("POST", `${base}/read0001/run`, {});
  expect(fired.data.entry.kind).toBe("fired");
  const id = fired.data.entry.ticketId;
  const call = await until(() => runOf(id), 30000, "scheduled ticket");
  expect(call.env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
  expect(call.args).toContain("--chrome");
  const ticket = await view(d, SLUG, id);
  expect(ticket.model).toBe("opus");
  expect(ticket.browsers).toEqual([CHROME_PICK]);
  expect(ticket.accountPin).toBeUndefined();
  expect(ticket.waitsForAi ?? null).toBeNull();
}, 45000);
