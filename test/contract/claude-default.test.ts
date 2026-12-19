// Regression coverage for upgrades with a second Claude folder and stale assignments.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

beforeAll(async () => {
  d = await startDaemon({
    env: { FAKE_ENV_KEYS: "CLAUDE_CONFIG_DIR", FAKE_ENV_PREFIXES: "CKANBAN_TICKET", FAKE_SCRIPT_DIR: s.dir },
    before: ({ home }) => {
      writeRemoteJson(home, true);
      writeFileSync(join(home, "claude-accounts.json"), JSON.stringify({
        accounts: [{id: "default", name: "A"}, {id: "b", name: "B"}], active: "b", chrome: "b", auto: true, out: {}
      }));
      const seen = "2026-11-01T10:00:00.000Z";
      const chromes = { browsers: [{ deviceId: CHROME_PICK.id, name: "Work", label: "Browser 1", osPlatform: "mac", firstSeenAt: seen, lastSeenAt: seen, hint: null }], listedAt: seen, connected: [CHROME_PICK.id] };
      writeFileSync(join(home, "browsers.json"), JSON.stringify(chromes, null, 2));
    },
  });
  expect((await d.api("POST", "/api/profiles", { name: "Accounts", path: d.project })).status).toBe(201);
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

test("old account settings are inert and management routes are gone", async () => {
  expect((await d.api("GET", "/api/claude-signin/accounts")).status).toBe(404);
  expect((await phone(d, "POST", "/api/claude-signin/accounts/active", {id:"default"})).status).toBe(404);
  expect((await phone(d, "POST", "/api/claude-signin/start", { account: "b" })).status).toBe(400);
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
  const profile = join(d.home, "profiles", SLUG);
  const presets = join(profile, "huddle-presets.json");
  const rows = existsSync(presets) ? JSON.parse(readFileSync(presets, "utf8")) : [];
  rows.push({name:"reader", provider:"claude", model:"opus", account:"b", prompt:"Read the notes."});
  writeFileSync(presets, JSON.stringify(rows));
  const base = `/api/profiles/${SLUG}/schedules`;
  const sc = await d.api("POST", base, {name:"Read", title:"Read", body:"Notes", cron:"0 9 * * *", enabled:false, teammate:"reader", browsers:[CHROME_PICK]});
  expect(sc.status).toBe(201);
  const file = join(profile, "schedules", sc.data.id + ".json");
  writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file,"utf8")), account:"b"}));
  const fired = await d.api("POST", `${base}/${sc.data.id}/run`, {});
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
