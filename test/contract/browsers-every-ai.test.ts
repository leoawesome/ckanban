// Outside-in contract: one board browser choice gives all four AIs the same board browsers (contracts/api.md
// "Browsers and devices"). The board's saved choice here is an old one, from before board browsers had a default: a
// board browser plus one of the user's Chromes. The board's list is a hard limit, so all four AIs get that board browser
// alone (never the default, Everyday, which isn't on the list); Claude also keeps Claude in Chrome while the own-Chrome
// opt-in is on. No real Chrome or AI starts: stubs and fakes.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { defaultId, fixtureBot, startAgentDaemon as startDaemon } from "./huddle-bots";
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
  d = await startDaemon({ env: { FAKE_TRANSCRIPT: "1", FAKE_ENV_PREFIXES: "CKANBAN_QUICK_CHAT" }, before: ({ home }) => writeFileSync(join(home, "browsers.json"), JSON.stringify(CHROMES, null, 2)) });
  expect((await d.api("POST", "/api/profiles", { name: "Every AI", path: d.project })).status).toBe(201);
  await until(async () => (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.length === 1, 15_000, "the Everyday browser");
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const user = (method: string, path: string, body?: unknown) => asUser(d.url, method, path, body);
const T = (id: string) => `/api/profiles/${SLUG}/tickets/${id}`;
const browserKeys = (servers: Record<string, unknown> | undefined) => Object.keys(servers ?? {}).filter((k) => k.startsWith("browser-")).sort();

test("same board choice: all four AIs get the same board browsers", async () => {
  const added = await user("POST", "/api/board-browsers", { name: "Shop WhatsApp" });
  expect(added.status).toBe(200);
  const shop = added.data.added as string;
  expect((await user("PATCH", "/api/board-browsers", { ownChrome: true })).status).toBe(200);
  // The old kind of board choice: a board browser and one of the user's Chromes together.
  const picks = [{ kind: "board", id: shop, note: "Customers" }, { kind: "chrome", id: "dev-work-1" }];
  expect((await user("PATCH", `/api/profiles/${SLUG}`, { browsers: picks })).status).toBe(200);
  const want = [`browser-${shop}`];

  // A Claude task following the board's choice.
  const claude = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { teammate: defaultId, title: "Claude task", body: "x" })).data.id as string;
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
  const codex = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { teammate: fixtureBot(d, "codex"), title: "Codex task RESULT-DONE", body: "x", provider: "codex", model: "gpt-fake-1", effort: "low" })).data.id as string;
  expect((await d.api("POST", `${T(codex)}/chat`, { text: "go" })).status).toBe(202);
  const start = await until(
    () => (readJsonl(d.env.FAKE_CODEX_LOG) as any[]).find((l) => l.method === "thread/start" && l.params.config?.mcp_servers?.ckanban?.env?.CKANBAN_TICKET === `${SLUG}/${codex}`) ?? null,
    30_000,
    "the Codex run",
  );
  expect(browserKeys(start.params.config.mcp_servers)).toEqual(want);
}, MANY_USER_REQUESTS_MS);

const rows = (file: string): any[] => existsSync(file) ? readJsonl(file) : [];
const acpFile = (ai: string) => ai === "gemini" ? d.env.FAKE_AGY_LOG : d.env.FAKE_GROK_LOG;
/** An ACP session's tool servers by the board's own names (Grok gets each as `board-<name>`). */
const plainName = (name: string) => name.replace(/^board-/, "");
const acpServers = (row: any) => Object.fromEntries(row.params.mcpServers.map((s: any) => [plainName(s.name), s]));

for (const ai of ["gemini", "grok"]) {
  test(`${ai} ticket inherits only the selected browser`, async () => {
    const id = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { teammate: fixtureBot(d, ai), title: "Browser RESULT-DONE", body: "x", provider: ai, model: ai + "-fake", effort: "low" })).data.id;
    expect((await d.api("POST", `${T(id)}/chat`, { text: "go" })).status).toBe(202);
    const prompt = await until(() => rows(acpFile(ai)).find(l => l.method === "session/prompt") ?? null, 30000, "ticket prompt");
    expect(browserKeys(acpServers(rows(acpFile(ai)).find(l => l.method === "session/new")))).toEqual(["browser-shop-whatsapp"]);
    expect(JSON.stringify(prompt)).toContain("browser-shop-whatsapp");
    expect(JSON.stringify(prompt)).not.toContain("no clicks, tabs or screenshots");
    if (ai === "gemini") expect(JSON.stringify(prompt)).toContain("call_mcp_tool");
  }, 45000);
}

const base = `/api/profiles/${SLUG}/chats`;
function launches(ai: string, id: string) {
  if (ai === "claude") return rows(d.env.FAKE_ARGS_FILE).filter(c => !c.args.includes("/context") && c.env?.CKANBAN_QUICK_CHAT === `${SLUG}/${id}` && c.args.includes("--mcp-config"))
    .map(c => ({ servers: JSON.parse(c.args[c.args.indexOf("--mcp-config")+1]).mcpServers, prompt: c.args.join(" "), resume: c.args.includes("--resume") }));
  if (ai === "codex") return rows(d.env.FAKE_CODEX_LOG).filter(l => l.params?.config?.mcp_servers?.ckanban?.env?.CKANBAN_QUICK_CHAT === `${SLUG}/${id}`)
    .map(l => ({ servers: l.params.config.mcp_servers, prompt: JSON.stringify(l.params), resume: l.method === "thread/resume" }));
  const log = rows(acpFile(ai));
  return log.flatMap((l, i) => l.params?.mcpServers?.some((s: any) => plainName(s.name) === "ckanban" && s.env.some((e: any) => e.name === "CKANBAN_QUICK_CHAT" && e.value === `${SLUG}/${id}`))
    ? [{ servers: acpServers(l), prompt: JSON.stringify(log.slice(i).find(r => r.method === "session/prompt")), resume: l.method !== "session/new" }] : []);
}
const idle = (id: string) => until(async () => (await d.api("GET", `${base}/${id}`)).data.running === false, 30000, "chat idle");
const claim = (id: string, token: string) => d.api("POST", `/api/board-browsers/${id}/claim`, { token });

for (const ai of ["claude", "codex", "gemini", "grok"]) {
  test(`${ai} quick chat refreshes browser access on resume and releases each grant`, async () => {
    const shop = "shop-whatsapp";
    const select = async (browsers: unknown[]) => expect((await user("PATCH", `/api/profiles/${SLUG}`, { browsers })).status).toBe(200);
    await select([{ kind: "board", id: shop, note: "Customers" }]);
    const r = await user("POST", base, { text: "hi", ai: "teammate:" + (ai === "claude" ? defaultId : fixtureBot(d, ai)) });
    expect(r.status).toBe(201);
    const id = r.data.id;
    for (const [i, name] of [shop, "everyday"].entries()) {
      if (i) {
        await select([]);
        expect((await user("POST", `${base}/${id}/messages`, { text: "again" })).status).toBe(200);
      }
      await idle(id);
      const run = launches(ai, id)[i]!;
      expect(run.resume).toBe(i === 1);
      expect(browserKeys(run.servers)).toEqual([`browser-${name}`]);
      expect(run.prompt).toContain(`browser-${name}`);
      expect(run.prompt).not.toContain("browser_ask_sign_in");
      if (ai === "claude") expect(run.prompt).toContain("--no-chrome");
      if (ai === "gemini") expect(run.prompt).toContain("call_mcp_tool");
      const args = run.servers[`browser-${name}`].args;
      expect(args).toContain("--claim");
      expect(args).not.toContain("--pages");
      expect((await claim(name, args[args.indexOf("--claim")+1])).status).toBe(403);
    }
  }, MANY_USER_REQUESTS_MS);
}

test("a personal Chrome alone gives Codex no fallback browser", async () => {
  expect((await user("PATCH", `/api/profiles/${SLUG}`, { browsers: [{ kind: "chrome", id: "dev-work-1" }] })).status).toBe(200);
  const { data: { id } } = await user("POST", base, { text: "hi", ai: "teammate:" + fixtureBot(d, "codex") });
  await idle(id);
  const run = launches("codex", id)[0]!;
  expect(browserKeys(run.servers)).toEqual([]);
  expect(run.prompt).toContain("This run has no browser");
}, 45000);

for (const fakeMode of ["slow", "fail"]) {
  test(`quick chat releases the grant after ${fakeMode === "slow" ? "stop" : "provider error"}`, async () => {
    const board = await startDaemon({ fakeMode });
    try {
      expect((await board.api("POST", "/api/profiles", { name: "Every AI", path: board.project })).status).toBe(201);
      const started = await asUser(board.url, "POST", base, { ai: "teammate:" + defaultId, text: "hi" });
      expect(started.status).toBe(201);
      const path = `${base}/${started.data.id}`;
      const args = await until(() => rows(board.env.FAKE_ARGS_FILE).find(c => !c.side && c.args.includes("--mcp-config"))?.args ?? null, 30000, "Claude launch");
      const servers = JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers;
      const tool = servers["browser-everyday"].args;
      expect(tool).toContain("--quick-chat");
      const token = tool[tool.indexOf("--claim") + 1];
      if (fakeMode === "slow") {
        expect((await asUser(board.url, "POST", path + "/stop", {})).status).toBe(200);
      } else {
        await until(async () => (await board.api("GET", path)).data.error?.includes("boom"), 30000, "provider failure");
      }
      await until(async () => (await board.api("GET", path)).data.running === false, 30000, "reply ended");
      expect((await board.api("POST", "/api/board-browsers/everyday/claim", { token })).status).toBe(403);
    } finally {
      await board.stop();
    }
  }, MANY_USER_REQUESTS_MS);
}

test("Claude quick chat requires opt-in even when the board only lists personal Chrome", async () => {
  expect((await user("PATCH", "/api/board-browsers", { ownChrome: true })).status).toBe(200);
  expect((await user("PATCH", `/api/profiles/${SLUG}`, { browsers: [{ kind: "chrome", id: "dev-work-1" }] })).status).toBe(200);
  for (const ownChrome of [true, false]) {
    expect((await user("PATCH", "/api/board-browsers", { ownChrome })).status).toBe(200);
    const { data: { id } } = await user("POST", base, { text: "hi", ai: "teammate:" + defaultId });
    await idle(id);
    const run = launches("claude", id)[0]!;
    expect(browserKeys(run.servers)).toEqual([]);
    expect(run.prompt).toContain(ownChrome ? "--chrome" : "--no-chrome");
    if (!ownChrome) expect(run.prompt).toContain("This run has no browser");
  }
}, MANY_USER_REQUESTS_MS);
