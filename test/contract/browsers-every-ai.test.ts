// Outside-in contract: one board browser choice gives Claude and Codex the same board browsers (contracts/api.md
// "Browsers and devices"). The board's saved choice here is an old one, from before board browsers had a default: a
// board browser plus one of the user's Chromes. The board's list is a hard limit, so both AIs get that board browser
// alone (never the default, Everyday, which isn't on the list); Claude also keeps Claude in Chrome while the own-Chrome
// opt-in is on. No real Chrome or AI starts: stubs and fakes.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { asUser, MANY_USER_REQUESTS_MS } from "./user-browser";

let d: Daemon;
const SLUG = "every-ai";
const SEEN = "2026-11-01T10:00:00.000Z";
const CHROMES = {
  browsers: [{ deviceId: "dev-work-1", name: "Work", label: "Browser 1", osPlatform: "mac", firstSeenAt: SEEN, lastSeenAt: SEEN, hint: null }],
  listedAt: SEEN,
  connected: ["dev-work-1"],
};

beforeAll(async () => {
  d = await startDaemon({ before: ({ home }) => writeFileSync(join(home, "browsers.json"), JSON.stringify(CHROMES, null, 2)) });
  expect((await d.api("POST", "/api/profiles", { name: "Every AI", path: d.project })).status).toBe(201);
  await until(async () => (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.length === 1, 15_000, "the Everyday browser");
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const user = (method: string, path: string, body?: unknown) => asUser(d.url, method, path, body);
const T = (id: string) => `/api/profiles/${SLUG}/tickets/${id}`;
const browserKeys = (servers: Record<string, unknown> | undefined) => Object.keys(servers ?? {}).filter((k) => k.startsWith("browser-")).sort();

test("same board choice: Claude and Codex get the same board browsers", async () => {
  const added = await user("POST", "/api/board-browsers", { name: "Shop WhatsApp" });
  expect(added.status).toBe(200);
  const shop = added.data.added as string;
  expect((await user("PATCH", "/api/board-browsers", { ownChrome: true })).status).toBe(200);
  // The old kind of board choice: a board browser and one of the user's Chromes together.
  const picks = [{ kind: "board", id: shop, note: "Customers" }, { kind: "chrome", id: "dev-work-1" }];
  expect((await user("PATCH", `/api/profiles/${SLUG}`, { browsers: picks })).status).toBe(200);
  const want = [`browser-${shop}`];

  // A Claude task following the board's choice.
  const claude = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title: "Claude task", body: "x" })).data.id as string;
  const argsFile = d.env.FAKE_ARGS_FILE;
  const calls = () => (existsSync(argsFile) ? readFileSync(argsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  expect((await d.api("POST", `${T(claude)}/chat`, { text: "go" })).status).toBe(202);
  const run = await until(
    // The board's only Claude run so far: the first one whose tools include a board browser.
    () => calls().find((c: any) => !c.side && c.args.includes("--mcp-config") && browserKeys(JSON.parse(c.args[c.args.indexOf("--mcp-config") + 1]).mcpServers).length > 0) ?? null,
    15_000,
    "the Claude run",
  );
  const claudeServers = JSON.parse(run.args[run.args.indexOf("--mcp-config") + 1]).mcpServers;
  expect(browserKeys(claudeServers)).toEqual(want);
  // Claude also keeps the user's own Chrome (the opt-in is on).
  expect(run.args).toContain("--chrome");

  // A Codex task on the same board, following the same choice.
  const codex = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title: "Codex task RESULT-DONE", body: "x", provider: "codex", model: "gpt-fake-1", effort: "low" })).data.id as string;
  expect((await d.api("POST", `${T(codex)}/chat`, { text: "go" })).status).toBe(202);
  const start = await until(
    () => (readJsonl(d.env.FAKE_CODEX_LOG) as any[]).find((l) => l.method === "thread/start" && l.params.config?.mcp_servers?.ckanban?.env?.CKANBAN_TICKET === `${SLUG}/${codex}`) ?? null,
    30_000,
    "the Codex run",
  );
  expect(browserKeys(start.params.config.mcp_servers)).toEqual(want);
}, MANY_USER_REQUESTS_MS);
