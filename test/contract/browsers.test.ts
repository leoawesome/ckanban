// Outside-in contract for board browsers (/api/board-browsers), named Chromes (/api/browsers) and shared devices
// (/api/devices, a ticket's /devices take and release). See contracts/api.md "Browsers and devices" and
// contracts/data-files.md (devices.json, browsers.json, board-browsers.json).
// No real Chrome ever starts: the daemon's Chrome is the stub from daemon.ts (it notes its arguments and exits), and
// "user only" requests come from user-browser.ts. The fake Claude runs in slow mode, so a run stays active until the
// test stops it (a run holds its devices while it runs, and a board browser from its tools' first call).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { asUser, MANY_USER_REQUESTS_MS } from "./user-browser";

let d: Daemon;
const SLUG = "browsers";
const RUN = "x-ckanban-run";
const HUDDLE = "x-ckanban-huddle-agent";

// Two Chromes a run listed earlier (browsers.json, as data-files.md describes it). One id needs percent-encoding.
const SEEN = "2026-11-01T10:00:00.000Z";
const CHROMES = {
  browsers: [
    { deviceId: "dev-work-1", name: "Work", label: "Browser 1", osPlatform: "mac", firstSeenAt: SEEN, lastSeenAt: SEEN, hint: null },
    { deviceId: "dev:home.2", name: "", label: "Browser 2", firstSeenAt: SEEN, lastSeenAt: SEEN, hint: { site: "mail.google.com", at: SEEN } },
  ],
  listedAt: SEEN,
  connected: ["dev-work-1"],
};

beforeAll(async () => {
  d = await startDaemon({
    fakeMode: "slow",
    // Every run here is stopped by the test; a long run keeps the sign-in pause test's run alive while a loaded
    // machine makes each user request slow (it once outlasted the default 30 s).
    env: { FAKE_SLOW_MS: "120000" },
    before: ({ home }) => writeFileSync(join(home, "browsers.json"), JSON.stringify(CHROMES, null, 2)),
  });
  expect((await d.api("POST", "/api/profiles", { name: "Browsers", path: d.project })).status).toBe(201);
  // A new install's one-time setup (in the background at start) makes the empty "Everyday" default browser.
  await until(async () => (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.length === 1, 15_000, "the Everyday browser");
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const user = (method: string, path: string, body?: unknown) => asUser(d.url, method, path, body);
const origin = () => ({ origin: d.url });
const readJson = (name: string) => JSON.parse(readFileSync(join(d.home, name), "utf8"));
const ticket = async (title: string) => (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title, body: "x" })).data.id as string;
const getTicket = async (id: string) => (await d.api("GET", `/api/profiles/${SLUG}/tickets/${id}`)).data;

/** Starts a run on the ticket (the fake Claude then sleeps) and waits until the board shows it running. */
async function startRun(id: string) {
  expect((await d.api("POST", `/api/profiles/${SLUG}/tickets/${id}/chat`, { text: "go" })).status).toBe(202);
  await until(async () => (await getTicket(id)).running === true, 15_000, "the run to start");
}
async function stopRun(id: string) {
  expect((await d.api("POST", `/api/profiles/${SLUG}/tickets/${id}/stop`, {})).status).toBe(200);
  await until(async () => (await getTicket(id)).running === false, 15_000, "the run to end");
}

function expectBrowsersView(v: any) {
  expect(Array.isArray(v.browsers)).toBe(true);
  expect(Array.isArray(v.connected)).toBe(true);
  expect(Array.isArray(v.boardBrowsers)).toBe(true);
  expect(v.chrome).toEqual({ installed: true, message: null });
  expect(typeof v.ownChrome).toBe("boolean");
  // Exactly one default whenever the list isn't empty.
  if (v.boardBrowsers.length) expect(v.boardBrowsers.filter((b: any) => b.default === true).length).toBe(1);
  // `allowed`: what the board may use (no list: the default board browser alone); `missing`: removed browsers its list names.
  const def = v.boardBrowsers.find((b: any) => b.default === true);
  expect(v.boards).toContainEqual({ slug: SLUG, name: "Browsers", chrome: null, browsers: null, allowed: def ? [{ kind: "board", id: def.id }] : [], missing: [] });
}

describe("browsers view", () => {
  test("GET /api/board-browsers and GET /api/browsers answer the same view, with the Chromes runs listed", async () => {
    const a = await d.api("GET", "/api/board-browsers");
    const b = await d.api("GET", "/api/browsers");
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.data).toEqual(b.data);
    expectBrowsersView(a.data);
    expect(a.data.browsers).toEqual(CHROMES.browsers);
    expect(a.data.listedAt).toBe(SEEN);
    expect(a.data.connected).toEqual(["dev-work-1"]);
    // A new install: one empty "Everyday" browser, the default, shared; Chrome not started; own Chrome off.
    expect(a.data.boardBrowsers.map((b: any) => b.id)).toEqual(["everyday"]);
    expect(a.data.boardBrowsers[0]).toMatchObject({ name: "Everyday", note: "", sharing: "shared", default: true, signedIn: false, state: "stopped" });
    expect(a.data.ownChrome).toBe(false);
    expect(statSync(join(d.home, "browsers", "everyday")).mode & 0o777).toBe(0o700);
    expect(readJson("board-browsers.json")).toMatchObject({ ownChrome: false, setup: 1 });
    expect(d.chromeStarts()).toEqual([]);
    // Runs read it too.
    expect((await d.api("GET", "/api/board-browsers", undefined, { [RUN]: `${SLUG}/t_20260101_aaaa` })).status).toBe(200);
  });
});

describe("named Chromes (/api/browsers)", () => {
  test("rename saves the name in browsers.json; the id is percent-decoded", async () => {
    const r = await d.api("PATCH", `/api/browsers/${encodeURIComponent("dev:home.2")}`, { name: "  Home   one " });
    expect(r.status).toBe(200);
    expectBrowsersView(r.data);
    expect(r.data.browsers.find((x: any) => x.deviceId === "dev:home.2").name).toBe("Home one");
    expect(readJson("browsers.json").browsers.find((x: any) => x.deviceId === "dev:home.2").name).toBe("Home one");
  });

  test("bad names, duplicates, unknown Chromes and callers that aren't the user", async () => {
    const path = "/api/browsers/dev-work-1";
    expect((await d.api("PATCH", path, { name: 5 })).status).toBe(400);
    expect((await d.api("PATCH", path, {})).status).toBe(400);
    const dup = await d.api("PATCH", path, { name: "home ONE" });
    expect(dup.status).toBe(409);
    expect(typeof dup.data.error).toBe("string");
    expect((await d.api("PATCH", "/api/browsers/nope", { name: "X" })).status).toBe(404);
    expect((await d.api("DELETE", "/api/browsers/nope")).status).toBe(404);
    for (const h of [{ [RUN]: `${SLUG}/t_20260101_aaaa` }, { [HUDDLE]: "token" }] as Record<string, string>[]) {
      expect((await d.api("PATCH", path, { name: "Run" }, h)).status).toBe(403);
      expect((await d.api("DELETE", path, undefined, h)).status).toBe(403);
    }
    expect(readJson("browsers.json").browsers.find((x: any) => x.deviceId === "dev-work-1").name).toBe("Work");
  });

  test("DELETE forgets the Chrome", async () => {
    const r = await d.api("DELETE", `/api/browsers/${encodeURIComponent("dev:home.2")}`);
    expect(r.status).toBe(200);
    expectBrowsersView(r.data);
    expect(r.data.browsers.map((x: any) => x.deviceId)).toEqual(["dev-work-1"]);
    expect(readJson("browsers.json").browsers.map((x: any) => x.deviceId)).toEqual(["dev-work-1"]);
  });
});

describe("board browsers (/api/board-browsers)", () => {
  let id = "";

  test("changes are the user's only: no Origin, a plain program or a run gets 403", async () => {
    expect((await d.api("POST", "/api/board-browsers", { name: "Nope" })).status).toBe(403);
    const r = await d.api("POST", "/api/board-browsers", { name: "Nope" }, origin());
    expect(r.status).toBe(403);
    expect(r.data.error).toMatch(/user/);
    expect((await d.api("POST", "/api/board-browsers", { name: "Nope" }, { ...origin(), [RUN]: `${SLUG}/t_20260101_aaaa` })).status).toBe(403);
    // Quirk: the check runs before the route is matched, so even a path that doesn't exist is 403 for a run.
    expect((await d.api("POST", "/api/board-browsers/x/no-such-action", {}, { [RUN]: `${SLUG}/t_20260101_aaaa` })).status).toBe(403);
    // Nothing was added.
    expect(readJson("board-browsers.json").browsers.map((x: any) => x.id)).toEqual(["everyday"]);
  });

  test("POST adds a browser with its own folder and saves board-browsers.json", async () => {
    const r = await user("POST", "/api/board-browsers", { name: "  Work   WhatsApp " });
    expect(r.status).toBe(200);
    expectBrowsersView(r.data);
    id = r.data.added;
    expect(id).toBe("work-whatsapp");
    const b = r.data.boardBrowsers.find((x: any) => x.id === id);
    expect(b).toMatchObject({
      id, name: "Work WhatsApp", lastUsedAt: null, lastSite: null, keepRunning: false, signedIn: false, startUrl: null, check: null,
      state: "stopped", signIn: "Not checked", signInSite: null, checkedAt: null, inUse: 0, windowPending: false, error: null,
      folder: join(d.home, "browsers", id),
      // A WhatsApp name: one task at a time. Not the default: Everyday keeps it.
      note: "", sharing: "single", default: false,
    });
    expect(typeof b.createdAt).toBe("string");
    expect(statSync(b.folder).isDirectory()).toBe(true);
    expect(statSync(b.folder).mode & 0o777).toBe(0o700);
    const file = readJson("board-browsers.json");
    expect(file.browsers.map((x: any) => x.id)).toEqual(["everyday", id]);
    expect(file.running).toEqual({});
    // Adding never starts Chrome.
    expect(d.chromeStarts()).toEqual([]);
  });

  test("names must be given and differ (case aside); a second one with a clashing slug gets its own id", async () => {
    expect((await user("POST", "/api/board-browsers", { name: "   " })).status).toBe(400);
    expect((await user("POST", "/api/board-browsers", {})).status).toBe(400);
    expect((await user("POST", "/api/board-browsers", { name: "work whatsapp" })).status).toBe(409);
    const r = await user("POST", "/api/board-browsers", { name: "Work: WhatsApp!" });
    expect(r.status).toBe(200);
    expect(r.data.added).toBe("work-whatsapp-2");
    expect((await user("DELETE", "/api/board-browsers/work-whatsapp-2")).status).toBe(200);
  });

  test("PATCH renames, sets the start page and keep running, and checks each", async () => {
    const r = await user("PATCH", `/api/board-browsers/${id}`, { name: "Business WhatsApp", startUrl: "web.whatsapp.com" });
    expect(r.status).toBe(200);
    expect(r.data.boardBrowsers.find((x: any) => x.id === id)).toMatchObject({ id, name: "Business WhatsApp", startUrl: "https://web.whatsapp.com/" });
    expect(readJson("board-browsers.json").browsers.find((x: any) => x.id === id)).toMatchObject({ id, name: "Business WhatsApp", startUrl: "https://web.whatsapp.com/" });
    expect((await user("PATCH", `/api/board-browsers/${id}`, { startUrl: "ftp://example.com" })).status).toBe(400);
    expect((await user("PATCH", `/api/board-browsers/${id}`, { keepRunning: "yes" })).status).toBe(400);
    expect((await user("PATCH", `/api/board-browsers/${id}`, { name: "" })).status).toBe(400);
    expect((await user("PATCH", "/api/board-browsers/nope", { name: "X" })).status).toBe(404);
    // The id stays; null clears the start page.
    const cleared = await user("PATCH", `/api/board-browsers/${id}`, { startUrl: null });
    expect(cleared.data.boardBrowsers.find((x: any) => x.id === id).startUrl).toBe(null);
  });

  test("ensure is only for a browser a run is using now", async () => {
    expect((await d.api("POST", "/api/board-browsers/nope/ensure", {})).status).toBe(404);
    const r = await d.api("POST", `/api/board-browsers/${id}/ensure`, {}, { [RUN]: `${SLUG}/t_20260101_aaaa` });
    expect(r.status).toBe(409);
    expect(typeof r.data.error).toBe("string");
    expect(d.chromeStarts()).toEqual([]);
  });

  test("sign-in starts the window without AI on the browser's own folder (no debugging port), then the browser as usual", async () => {
    const r = await user("POST", `/api/board-browsers/${id}/sign-in`, { url: "example.com/login" });
    expect(r.status).toBe(200);
    expect(r.data.opened).toBe(true);
    // The stub writes down its arguments once it runs: a moment after the answer.
    await until(() => d.chromeStarts().length > 0, 10_000, "the plain window's start");
    const plain = d.chromeStarts()[0];
    expect(plain).toContain(`--user-data-dir=${join(d.home, "browsers", id)}`);
    expect(plain).toContain("--use-mock-keychain");
    expect(plain.some((a) => a.startsWith("--headless") || a.startsWith("--remote-debugging"))).toBe(false);
    expect(plain.at(-1)).toBe("https://example.com/login");
    // The stub quits at once (as if the user quit it): the browser is started again hidden with its port, which the
    // stub fails (502); the failure shows on the browser, in plain words.
    await until(() => d.chromeStarts().length > 1, 10_000, "the browser started again after its window");
    const again = d.chromeStarts()[1];
    expect(again).toContain("--remote-debugging-port=0");
    expect(again).toContain("--headless=new");
    let v: any;
    for (let i = 0; i < 100; i++) {
      v = (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.find((x: any) => x.id === id);
      if (v.plainWindow === null && v.error) break;
      await Bun.sleep(100);
    }
    expect(v).toMatchObject({ state: "stopped", plainWindow: null });
    expect(typeof v.error).toBe("string");
    expect((await user("POST", `/api/board-browsers/${id}/sign-in`, { url: "not a url at all://" })).status).toBe(400);
    expect((await user("POST", "/api/board-browsers/nope/open", {})).status).toBe(404);
  });

  test("open (Look around) starts the normal window with its port, whatever the site; nothing is queued to cancel", async () => {
    // The stub dies at once: 502.
    for (const body of [{}, { url: "example.com/login" }, { url: "accounts.google.com" }]) {
      const n = d.chromeStarts().length;
      const r = await user("POST", `/api/board-browsers/${id}/open`, body);
      expect(r.status).toBe(502);
      const argv = d.chromeStarts()[n];
      expect(argv).toContain("--remote-debugging-port=0");
      expect(argv.some((a) => a.startsWith("--headless"))).toBe(false);
    }
    expect((await d.api("POST", `/api/board-browsers/${id}/cancel-window`, {}, origin())).status).toBe(403);
    const c = await user("POST", `/api/board-browsers/${id}/cancel-window`);
    expect(c.status).toBe(200);
    expect(c.data.cancelled).toBe(false);
    // No task waits for a sign-in in it.
    expect((await user("POST", `/api/board-browsers/${id}/signed-in`)).status).toBe(404);
  });

  test("the sign-in screen and its input need a running browser that needs sign-in", async () => {
    expect((await user("POST", `/api/board-browsers/${id}/screen`, {})).status).toBe(409);
    expect((await user("POST", "/api/board-browsers/nope/screen", {})).status).toBe(404);
    // The input's shape is checked first.
    expect((await user("POST", `/api/board-browsers/${id}/input`, { type: "click", x: 2, y: 0 })).status).toBe(400);
    expect((await user("POST", `/api/board-browsers/${id}/input`, { type: "key", key: "Escape" })).status).toBe(400);
    expect((await user("POST", `/api/board-browsers/${id}/input`, { type: "scroll" })).status).toBe(400);
    expect((await user("POST", `/api/board-browsers/${id}/input`, { type: "text", text: "hi" })).status).toBe(409);
  });

  test("close on a browser that isn't running says it is closed", async () => {
    const r = await user("POST", `/api/board-browsers/${id}/close`, {});
    expect(r.status).toBe(200);
    expectBrowsersView(r.data);
    expect(r.data.closed).toBe(true);
    expect(typeof r.data.message).toBe("string");
  });

  test("a run holds it only from its tools' first call (claim): then close and remove are refused; after the run, the secret and ensure are 409/403", async () => {
    const t = await ticket("Uses the browser");
    // Choosing a board browser for a ticket is the user's too.
    expect((await d.api("PATCH", `/api/profiles/${SLUG}/tickets/${t}`, { browsers: [{ kind: "board", id }] }, origin())).status).toBe(403);
    // A browser that isn't on the board's list (none: the default board browser only) is refused, by name.
    const off = await user("PATCH", `/api/profiles/${SLUG}/tickets/${t}`, { browsers: [{ kind: "board", id }] });
    expect(off.status).toBe(400);
    const name = (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.find((x: any) => x.id === id).name;
    expect(off.data.error).toBe(`"${name}" isn't on the Browsers board's browser list (it can use: Everyday). Change the list in the Browsers window, under Browsers each board uses.`);
    // The user puts it on the board's list (with the default); the ticket may then pick it.
    expect((await user("PATCH", `/api/profiles/${SLUG}`, { browsers: [{ kind: "board", id: "everyday" }, { kind: "board", id }] })).status).toBe(200);
    const set = await user("PATCH", `/api/profiles/${SLUG}/tickets/${t}`, { browsers: [{ kind: "board", id, note: "for customers" }] });
    expect(set.status).toBe(200);
    expect(set.data.browsers).toEqual([{ kind: "board", id, note: "for customers" }]);
    const before = d.chromeStarts().length;
    const calls = () => readFileSync(d.env.FAKE_ARGS_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const sent = existsSync(d.env.FAKE_ARGS_FILE) ? calls().length : 0;
    await startRun(t);
    // The run gets the browser's tool server with its secret, but holds nothing and starts nothing yet.
    // The run's Claude (not any other Claude call the board makes): the one given this browser's tool server.
    const browserTool = (c: any): string[] | null => {
      const i = c.args.indexOf("--mcp-config");
      return i < 0 ? null : JSON.parse(c.args[i + 1]).mcpServers?.[`browser-${id}`]?.args ?? null;
    };
    const tool: string[] = await until(() => (existsSync(d.env.FAKE_ARGS_FILE) ? calls().slice(sent).map(browserTool).find(Boolean) ?? null : null), 10_000, "the run's Claude");
    expect(tool).toContain("browser-mcp");
    const secret = tool[tool.indexOf("--claim") + 1];
    expect(secret).toMatch(/^[0-9a-f]{48}$/);
    const idle = (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.find((x: any) => x.id === id);
    expect(idle).toMatchObject({ inUse: 0, holders: [] });
    expect(d.chromeStarts().length).toBe(before);

    // Nobody else can hold it: no secret, a wrong one, the user, a run header.
    expect((await d.api("POST", `/api/board-browsers/${id}/claim`, {}, { [RUN]: `${SLUG}/${t}` })).status).toBe(403);
    expect((await d.api("POST", `/api/board-browsers/${id}/claim`, { token: "0".repeat(48) })).status).toBe(403);
    expect((await user("POST", `/api/board-browsers/${id}/claim`, { token: "nope" })).status).toBe(403);

    // A WhatsApp browser is one task at a time: its tools are refused until the run takes its turn (the device of
    // the same name), and its server gets --single.
    expect(tool).toContain("--single");
    const refused = await d.api("POST", `/api/board-browsers/${id}/claim`, { token: secret });
    expect(refused.status).toBe(409);
    expect(refused.data.error).toContain(`take_devices tool (["${id}"])`);
    expect(d.chromeStarts().length).toBe(before);
    const devicesUrl = `/api/profiles/${SLUG}/tickets/${t}/devices`;
    expect((await d.api("POST", devicesUrl, { action: "take", names: [id], waitMs: 0 }, { [RUN]: `${SLUG}/${t}` })).data.ok).toBe(true);
    const turn = (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.find((x: any) => x.id === id).turn;
    expect(turn).toMatchObject({ usedBy: { slug: SLUG, id: t, title: "Uses the browser", board: "Browsers" }, waiting: 0 });
    expect((await d.api("GET", "/api/board-browsers")).data.boardBrowsers.find((x: any) => x.id === "everyday").turn).toBe(null);

    // The tools' first call holds it and starts it hidden (the stub then closes: 502, and the hold is dropped).
    const claim = await d.api("POST", `/api/board-browsers/${id}/claim`, { token: secret });
    expect(claim.status).toBe(502);
    await until(() => d.chromeStarts().length > before, 10_000, "a Chrome start for the run");
    const hidden = d.chromeStarts()[before];
    expect(hidden).toContain(`--user-data-dir=${join(d.home, "browsers", id)}`);
    expect(hidden.some((a) => a.startsWith("--headless"))).toBe(true);
    const after = (await d.api("GET", "/api/board-browsers")).data.boardBrowsers.find((x: any) => x.id === id);
    expect(after.inUse).toBe(0);
    expect(typeof after.lastUsedAt).toBe("string");

    await stopRun(t);
    // The run is over: its secret no longer works, and its turn on the browser is free.
    expect((await d.api("POST", `/api/board-browsers/${id}/claim`, { token: secret })).status).toBe(403);
    expect((await d.api("POST", `/api/board-browsers/${id}/ensure`, {})).status).toBe(409);
    expect((await d.api("GET", "/api/board-browsers")).data.boardBrowsers.find((x: any) => x.id === id).turn).toEqual({ usedBy: null, waiting: 0 });
    // The device the run's take added goes again (the shared devices tests below start from an empty list).
    expect((await user("DELETE", `/api/devices/${id}`)).status).toBe(200);
  }, 60_000);

  test("nothing picked is the board's list: the run gets each listed board browser's tool server", async () => {
    const t = await ticket("Any browser");
    const calls = () => readFileSync(d.env.FAKE_ARGS_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const sent = existsSync(d.env.FAKE_ARGS_FILE) ? calls().length : 0;
    await startRun(t);
    const servers = (c: any): Record<string, any> | null => {
      const i = c.args.indexOf("--mcp-config");
      const all = i < 0 ? null : JSON.parse(c.args[i + 1]).mcpServers;
      return all?.["browser-everyday"] ? all : null;
    };
    const got = await until(() => (existsSync(d.env.FAKE_ARGS_FILE) ? calls().slice(sent).map(servers).find(Boolean) ?? null : null), 10_000, "the run's Claude");
    expect(Object.keys(got).filter((k) => k.startsWith("browser-")).sort()).toEqual(["browser-everyday", `browser-${id}`].sort());
    expect(got["browser-everyday"].args).not.toContain("--single");
    expect(got[`browser-${id}`].args).toContain("--single");
    await stopRun(t);
    // Back to no list (the default board browser only) for the tests below.
    expect((await user("PATCH", `/api/profiles/${SLUG}`, { browsers: null })).status).toBe(200);
  }, 60_000);

  test("last pages: the run's tools save into the ticket's folder, and the next run hears where it was (cleaned)", async () => {
    const t = await ticket("Back to my pages");
    const pagesDir = join(d.home, "profiles", SLUG, "tickets", t, "browser-pages");
    // What a run's end saved (as the tool server writes it); one address still carries a token from an older save.
    mkdirSync(pagesDir, { recursive: true });
    const saved = { at: Date.now(), urls: ["https://github.com/acme/app/pulls?q=is%3Aopen", "https://app.example.com/oauth/callback?code=abc", "about:blank"] };
    writeFileSync(join(pagesDir, "everyday.json"), JSON.stringify(saved));
    const calls = () => readFileSync(d.env.FAKE_ARGS_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const sent = existsSync(d.env.FAKE_ARGS_FILE) ? calls().length : 0;
    await startRun(t);
    const run = await until(
      () => (existsSync(d.env.FAKE_ARGS_FILE) ? calls().slice(sent).find((c: any) => !c.side && c.args.includes("--mcp-config") && c.args[c.args.indexOf("--mcp-config") + 1].includes(`tickets/${t}/browser-pages`)) ?? null : null),
      10_000,
      "the run's Claude",
    );
    const servers = JSON.parse(run.args[run.args.indexOf("--mcp-config") + 1]).mcpServers;
    const args: string[] = servers["browser-everyday"].args;
    expect(args.filter((a) => a === "--pages").length).toBe(1);
    expect(args[args.indexOf("--pages") + 1].endsWith(join("tickets", t, "browser-pages"))).toBe(true);
    const system = run.args[run.args.indexOf("--append-system-prompt") + 1] as string;
    expect(system).toContain("Pages from this task's last run");
    expect(system).toContain('Last time you had github.com/acme/app/pulls open in "Everyday": https://github.com/acme/app/pulls?q=is%3Aopen');
    expect(system).toContain('Last time you had app.example.com/oauth open in "Everyday": https://app.example.com/oauth\n');
    expect(system).not.toContain("code=abc");
    expect(system).not.toContain("about:blank");
    await stopRun(t);
  }, 60_000);

  test("live tab picture: user only, only the ticket's own run's reported tab, 204 when there is none", async () => {
    const t = await ticket("Watch its tab");
    const live = `/api/profiles/${SLUG}/tickets/${t}/live-tab`;
    const calls = () => readFileSync(d.env.FAKE_ARGS_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const sent = existsSync(d.env.FAKE_ARGS_FILE) ? calls().length : 0;
    // No run: nothing to show (and nothing is taken).
    const none = await user("GET", live);
    expect(none.status).toBe(204);
    expect(none.headers["cache-control"]).toBe("no-store");
    await startRun(t);
    const everyday = (c: any): string[] | null => {
      const i = c.args.indexOf("--mcp-config");
      const a: string[] | undefined = i < 0 ? undefined : JSON.parse(c.args[i + 1]).mcpServers?.["browser-everyday"]?.args;
      // Only this run's own tools carry a claim (a side call, like a chat's, has none; under load one can come first).
      return a?.includes("--claim") ? a : null;
    };
    const tool: string[] = await until(() => (existsSync(d.env.FAKE_ARGS_FILE) ? calls().slice(sent).map(everyday).find(Boolean) ?? null : null), 10_000, "the run's Claude");
    const secret = tool[tool.indexOf("--claim") + 1];

    // The picture is the user's only: a plain program, a run (even this ticket's own) or a huddle helper gets 403.
    expect((await d.api("GET", live)).status).toBe(403);
    expect((await d.api("GET", `${live}?size=big`)).status).toBe(403);
    expect((await d.api("GET", live, undefined, { [RUN]: `${SLUG}/${t}` })).status).toBe(403);
    expect((await d.api("GET", live, undefined, { ...origin(), [HUDDLE]: "h1/qa" })).status).toBe(403);
    expect((await user("GET", `/api/profiles/${SLUG}/tickets/t_20260101_none/live-tab`)).status).toBe(404);
    expect((await user("GET", `/api/profiles/nope/tickets/${t}/live-tab`)).status).toBe(404);

    // Only the run's tools say which tab it works in: its secret, a browser it may use, a tab id.
    const tab = (token: string, target: string, browser = "everyday") => d.api("POST", `/api/board-browsers/${browser}/tab`, { token, target });
    expect((await tab("0".repeat(48), "ABC123")).status).toBe(403);
    expect((await tab("", "ABC123")).status).toBe(403);
    expect((await tab(secret, "../x")).status).toBe(400);
    expect((await tab(secret, "ABC123", "no-such-browser")).status).toBe(403);
    expect((await tab(secret, "ABC123")).data).toEqual({ ok: true });
    // The browser isn't running (the test's Chrome is a stub), so there is no picture of that tab, in either size.
    expect((await user("GET", `${live}?size=big`)).status).toBe(204);
    expect((await user("GET", live)).status).toBe(204);

    await stopRun(t);
    // The run is over: its secret no longer reports a tab.
    expect((await tab(secret, "ABC123")).status).toBe(403);
    expect((await user("GET", live)).status).toBe(204);
  }, MANY_USER_REQUESTS_MS);

  test("sign-in pause: a run's tools ask, the ticket shows it, Sign in opens the window without AI and its end answers it; the run's end clears it", async () => {
    const t = await ticket("Needs a sign-in");
    const calls = () => readFileSync(d.env.FAKE_ARGS_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const sent = existsSync(d.env.FAKE_ARGS_FILE) ? calls().length : 0;
    await startRun(t);
    const everyday = (c: any): string[] | null => {
      const i = c.args.indexOf("--mcp-config");
      const a: string[] | undefined = i < 0 ? undefined : JSON.parse(c.args[i + 1]).mcpServers?.["browser-everyday"]?.args;
      // Only the run's own tools carry a claim (other calls, like a chat's, have none).
      return a?.includes("--claim") ? a : null;
    };
    const tool: string[] = await until(() => (existsSync(d.env.FAKE_ARGS_FILE) ? calls().slice(sent).map(everyday).find(Boolean) ?? null : null), 10_000, "the run's Claude");
    const token = tool[tool.indexOf("--claim") + 1];
    const url = "/api/board-browsers/everyday/sign-in-pause";
    // Only the run's own secret starts a pause.
    expect((await d.api("POST", url, {})).status).toBe(403);
    expect((await d.api("POST", url, { token: "0".repeat(48) })).status).toBe(403);
    expect((await d.api("POST", "/api/board-browsers/nope/sign-in-pause", { token })).status).toBe(403);
    expect((await getTicket(t)).signInPause).toBe(null);

    const first = await d.api("POST", url, { token, url: "https://www.notion.so/login?next=x", waitMs: 0 });
    expect(first.status).toBe(200);
    expect(first.data).toMatchObject({ state: "waiting", site: "notion.so", siteName: "notion.so", browser: "Everyday", url: "https://www.notion.so/login" });
    expect(typeof first.data.waitedMs).toBe("number");
    const pause = (await getTicket(t)).signInPause;
    expect(pause).toMatchObject({ browser: "everyday", browserName: "Everyday", site: "notion.so", siteName: "notion.so", url: "https://www.notion.so/login" });
    expect(Date.parse(pause.endsAt) - Date.parse(pause.since)).toBe(30 * 60_000);
    expect(pause).toMatchObject({ again: false, window: null, windowSite: null, busyWith: [] });

    // The buttons are the user's; a wrong ticket or a bad body is refused.
    const done = "/api/board-browsers/everyday/sign-in-pause/done";
    expect((await d.api("POST", done, { slug: SLUG, ticket: t }, origin())).status).toBe(403);
    expect((await user("POST", done, { slug: SLUG, ticket: "../x" })).status).toBe(400);
    expect((await user("POST", done, { slug: SLUG, ticket: "t_none" })).status).toBe(404);
    expect((await user("POST", "/api/board-browsers/everyday/sign-in-pause/open", { slug: SLUG, ticket: "t_none" })).status).toBe(404);

    // Sign in: the window without AI at the sign-in page, whatever the site, though the paused run holds the browser.
    // The stub quits at once, as if the user quit that Chrome: the waiting call hears it and the banner goes.
    const before = d.chromeStarts().length;
    const waiting = d.api("POST", url, { token, waitMs: 20_000 });
    await user("POST", "/api/board-browsers/everyday/sign-in-pause/open", { slug: SLUG, ticket: t });
    const answer = await waiting;
    expect(answer.data.state).toBe("done");
    const shown = d.chromeStarts()[before];
    expect(shown.some((a) => a.startsWith("--headless") || a.startsWith("--remote-debugging"))).toBe(false);
    expect(shown[shown.length - 1]).toBe("https://www.notion.so/login");
    expect((await getTicket(t)).signInPause).toBe(null);
    // Still signed out: the task asks again, and its 30 minutes count from the first ask.
    expect((await d.api("POST", url, { token, url: "https://www.notion.so/login", waitMs: 0 })).data.state).toBe("waiting");
    expect((await getTicket(t)).signInPause).toMatchObject({ again: true, since: pause.since, endsAt: pause.endsAt });
    // "I'm signed in" with no window open: the waiting call answers at once.
    const second = d.api("POST", url, { token, waitMs: 20_000 });
    await Bun.sleep(300);
    expect((await user("POST", done, { slug: SLUG, ticket: t })).status).toBe(200);
    expect((await second).data.state).toBe("done");
    expect((await getTicket(t)).signInPause).toBe(null);
    // Done again (from an old alert): a plain-words error the page can show.
    const again = await user("POST", done, { slug: SLUG, ticket: t });
    expect(again.status).toBe(404);
    expect(again.data.error).toBe("This task isn't waiting for a sign-in any more.");

    // A new pause ends with the run.
    expect((await d.api("POST", url, { token, site: "x.com", waitMs: 0 })).data).toMatchObject({ state: "waiting", site: "x.com" });
    expect((await getTicket(t)).signInPause.site).toBe("x.com");
    await stopRun(t);
    expect((await getTicket(t)).signInPause).toBe(null);
    expect((await d.api("POST", url, { token, waitMs: 0 })).status).toBe(403);
  }, 60_000);

  test("DELETE removes it and its folder", async () => {
    const folder = join(d.home, "browsers", id);
    expect((await d.api("DELETE", `/api/board-browsers/${id}`, undefined, origin())).status).toBe(403);
    const r = await user("DELETE", `/api/board-browsers/${id}`);
    expect(r.status).toBe(200);
    expectBrowsersView(r.data);
    expect(r.data.boardBrowsers.map((x: any) => x.id)).toEqual(["everyday"]);
    expect(readJson("board-browsers.json").browsers.map((x: any) => x.id)).toEqual(["everyday"]);
    expect(existsSync(folder)).toBe(false);
    expect((await user("DELETE", `/api/board-browsers/${id}`)).status).toBe(404);
  });
});

describe("board browser settings: note, sharing, default, own Chrome, picks", () => {
  const list = async () => (await d.api("GET", "/api/board-browsers")).data;
  const one = async (bid: string) => (await list()).boardBrowsers.find((x: any) => x.id === bid);
  const saved = (bid: string) => readJson("board-browsers.json").browsers.find((x: any) => x.id === bid);

  test("POST takes a note and sharing; PATCH changes them; each is checked and a bad field changes nothing", async () => {
    const r = await user("POST", "/api/board-browsers", { name: "Research", note: "  Google   and docs ", sharing: "single" });
    expect(r.status).toBe(200);
    expectBrowsersView(r.data);
    expect(r.data.boardBrowsers.find((x: any) => x.id === "research")).toMatchObject({ note: "Google and docs", sharing: "single", default: false });
    expect((await user("POST", "/api/board-browsers", { name: "Bad", sharing: "both" })).status).toBe(400);
    expect((await user("POST", "/api/board-browsers", { name: "Bad", note: 5 })).status).toBe(400);
    const p = await user("PATCH", "/api/board-browsers/research", { note: "x".repeat(200), sharing: "shared" });
    expect(p.status).toBe(200);
    expect(saved("research")).toMatchObject({ note: "x".repeat(120), sharing: "shared", default: false });
    expect((await user("PATCH", "/api/board-browsers/research", { name: "Renamed", sharing: "nope" })).status).toBe(400);
    expect((await user("PATCH", "/api/board-browsers/research", { note: [] })).status).toBe(400);
    expect(saved("research").name).toBe("Research");
    expect((await user("PATCH", "/api/board-browsers/research", { note: null })).data.boardBrowsers.find((x: any) => x.id === "research").note).toBe("");
    // Runs can't change them.
    expect((await d.api("PATCH", "/api/board-browsers/research", { note: "run" }, { [RUN]: `${SLUG}/t_20260101_aaaa` })).status).toBe(403);
  });

  test("Make default moves the one default in a single save; false is refused", async () => {
    const r = await user("PATCH", "/api/board-browsers/research", { default: true });
    expect(r.status).toBe(200);
    expectBrowsersView(r.data);
    expect(r.data.boardBrowsers.filter((x: any) => x.default).map((x: any) => x.id)).toEqual(["research"]);
    expect(readJson("board-browsers.json").browsers.filter((x: any) => x.default).map((x: any) => x.id)).toEqual(["research"]);
    expect((await user("PATCH", "/api/board-browsers/research", { default: false })).status).toBe(400);
    expect((await user("PATCH", "/api/board-browsers/research", { default: "yes" })).status).toBe(400);
    expect((await one("research")).default).toBe(true);
  });

  test("removing the default hands it on; the last browser can't be removed", async () => {
    const r = await user("DELETE", "/api/board-browsers/research");
    expect(r.status).toBe(200);
    expect(r.data.boardBrowsers.map((x: any) => [x.id, x.default])).toEqual([["everyday", true]]);
    const last = await user("DELETE", "/api/board-browsers/everyday");
    expect(last.status).toBe(409);
    expect(last.data.error).toMatch(/only board browser/);
    expect(existsSync(join(d.home, "browsers", "everyday"))).toBe(true);
  });

  test("picks: any board browser; the user's own Chrome only while the opt-in is on", async () => {
    const t = await ticket("Picks");
    const path = `/api/profiles/${SLUG}/tickets/${t}`;
    const any = await user("PATCH", path, { browsers: [{ kind: "any" }] });
    expect(any.status).toBe(200);
    expect(any.data.browsers).toEqual([{ kind: "any" }]);
    expect(any.data.chrome).toBe(null);
    expect((await user("PATCH", path, { browsers: [{ kind: "any" }, { kind: "board", id: "everyday" }] })).status).toBe(400);
    expect((await user("PATCH", path, { browsers: [{ kind: "nope" }] })).status).toBe(400);
    // Own Chrome is off: a Chrome or "ask" pick (or the old chrome field) is refused, on a ticket and on a board.
    for (const body of [{ browsers: [{ kind: "chrome", id: "dev-work-1" }] }, { browsers: [{ kind: "ask" }] }, { chrome: "dev-work-1" }]) {
      const r = await user("PATCH", path, body);
      expect(r.status).toBe(400);
      expect(r.data.error).toMatch(/own Chrome/);
    }
    expect((await user("PATCH", `/api/profiles/${SLUG}`, { browsers: [{ kind: "ask" }] })).status).toBe(400);
    expect((await getTicket(t)).browsers).toEqual([{ kind: "any" }]);
    // The opt-in: the user's only, a boolean.
    expect((await d.api("PATCH", "/api/board-browsers", { ownChrome: true }, origin())).status).toBe(403);
    expect((await user("PATCH", "/api/board-browsers", { ownChrome: "yes" })).status).toBe(400);
    expect((await user("PATCH", "/api/board-browsers", {})).status).toBe(400);
    const on = await user("PATCH", "/api/board-browsers", { ownChrome: true });
    expect(on.status).toBe(200);
    expect(on.data.ownChrome).toBe(true);
    expect(readJson("board-browsers.json").ownChrome).toBe(true);
    // On, a ticket may pick the user's Chrome once the board's list has it.
    expect((await user("PATCH", path, { browsers: [{ kind: "chrome", id: "dev-work-1" }] })).status).toBe(400);
    expect((await user("PATCH", `/api/profiles/${SLUG}`, { browsers: [{ kind: "chrome", id: "dev-work-1" }] })).status).toBe(200);
    const chrome = await user("PATCH", path, { browsers: [{ kind: "chrome", id: "dev-work-1" }] });
    expect(chrome.status).toBe(200);
    expect(chrome.data).toMatchObject({ browsers: [{ kind: "chrome", id: "dev-work-1" }], chrome: "dev-work-1" });
    // Off again: the saved pick stays as it is.
    expect((await user("PATCH", "/api/board-browsers", { ownChrome: false })).data.ownChrome).toBe(false);
    expect((await getTicket(t)).browsers).toEqual([{ kind: "chrome", id: "dev-work-1" }]);
    expect((await user("PATCH", `/api/profiles/${SLUG}`, { browsers: null })).status).toBe(200);
  }, MANY_USER_REQUESTS_MS);
});

describe("shared devices", () => {
  const take = (slug: string, id: string, names: unknown, waitMs = 0, caller = `${slug}/${id}`) =>
    d.api("POST", `/api/profiles/${slug}/tickets/${id}/devices`, { action: "take", names, waitMs }, { [RUN]: caller });
  const release = (slug: string, id: string, names?: unknown) =>
    d.api("POST", `/api/profiles/${slug}/tickets/${id}/devices`, { action: "release", ...(names === undefined ? {} : { names }) }, { [RUN]: `${slug}/${id}` });
  const devices = async () => (await d.api("GET", "/api/devices")).data as any[];
  const device = async (name: string) => (await devices()).find((x) => x.name === name);
  const file = () => JSON.parse(readFileSync(join(d.home, "devices.json"), "utf8")) as any[];

  test("an empty list at first", async () => {
    const r = await d.api("GET", "/api/devices");
    expect(r.status).toBe(200);
    expect(r.data).toEqual([]);
  });

  test("POST adds or changes a device (lowercase name, capacity 1..50) and writes devices.json", async () => {
    const r = await d.api("POST", "/api/devices", { name: " Leo-Phone ", description: "  The test phone ", capacity: 99 });
    expect(r.status).toBe(200);
    expect(r.data).toEqual([{ name: "leo-phone", description: "The test phone", capacity: 50, lastUsedAt: null, using: [], waiting: [] }]);
    const raw = readFileSync(join(d.home, "devices.json"), "utf8");
    expect(raw.endsWith("\n")).toBe(false);
    expect(JSON.parse(raw)).toEqual([{ name: "leo-phone", description: "The test phone", capacity: 50, lastUsedAt: null }]);
    const again = await d.api("POST", "/api/devices", { name: "leo-phone", capacity: 0 });
    expect(again.data[0]).toMatchObject({ name: "leo-phone", description: "The test phone", capacity: 1 });
  });

  test("bad names and callers that aren't the user", async () => {
    expect((await d.api("POST", "/api/devices", { name: "Two words" })).status).toBe(400);
    expect((await d.api("POST", "/api/devices", {})).status).toBe(400);
    for (const h of [{ [RUN]: `${SLUG}/t_20260101_aaaa` }, { [HUDDLE]: "token" }] as Record<string, string>[]) {
      expect((await d.api("POST", "/api/devices", { name: "x" }, h)).status).toBe(403);
      expect((await d.api("DELETE", "/api/devices/leo-phone", undefined, h)).status).toBe(403);
      expect((await d.api("POST", "/api/devices/leo-phone/free", { profile: SLUG, id: "t" }, h)).status).toBe(403);
      // Reading is for runs too.
      expect((await d.api("GET", "/api/devices", undefined, h)).status).toBe(200);
    }
  });

  test("take: one ticket holds it, a second waits in line and is told who has it; release hands it on", async () => {
    const a = await ticket("Holder");
    const b = await ticket("Waiter");
    const got = await take(SLUG, a, ["LEO-PHONE"]);
    expect(got.status).toBe(200);
    expect(got.data).toEqual({ ok: true, names: ["leo-phone"] });
    const held = await device("leo-phone");
    expect(held.using).toEqual([{ slug: SLUG, id: a, since: expect.any(String), title: "Holder", board: "Browsers" }]);
    expect(held.waiting).toEqual([]);
    expect(file().find((x) => x.name === "leo-phone").lastUsedAt).toBe(held.using[0].since);
    expect((await getTicket(a)).devices).toEqual({ using: [{ name: "leo-phone", since: held.using[0].since }], waiting: null });
    // Asking again for what it has is fine.
    expect((await take(SLUG, a, "leo-phone")).data).toEqual({ ok: true, names: ["leo-phone"] });

    const refused = await take(SLUG, b, ["leo-phone"], 0);
    expect(refused.status).toBe(200);
    expect(refused.data).toEqual({ ok: false, names: ["leo-phone"], place: 1, usedBy: [{ slug: SLUG, id: a, since: held.using[0].since, title: "Holder" }] });
    expect((await device("leo-phone")).waiting).toEqual([{ slug: SLUG, id: b, since: expect.any(String), title: "Waiter", board: "Browsers" }]);
    expect((await getTicket(b)).devices).toMatchObject({ using: [], waiting: { names: ["leo-phone"] } });

    // A holder can't ask for more until it lets go (all at once, so two tickets never wait on each other).
    expect((await take(SLUG, a, ["other-device"])).status).toBe(409);

    const rel = await release(SLUG, a, ["leo-phone"]);
    expect(rel.status).toBe(200);
    expect(rel.data).toEqual({ released: ["leo-phone"] });
    // The ticket in line gets it at once.
    expect((await device("leo-phone")).using.map((u: any) => u.id)).toEqual([b]);
    expect((await take(SLUG, b, ["leo-phone"])).data).toEqual({ ok: true, names: ["leo-phone"] });

    // The user's "Free it".
    const freed = await d.api("POST", "/api/devices/leo-phone/free", { profile: SLUG, id: b });
    expect(freed.status).toBe(200);
    expect(freed.data.find((x: any) => x.name === "leo-phone").using).toEqual([]);
    expect((await d.api("POST", "/api/devices/leo-phone/free", { profile: SLUG, id: b })).status).toBe(404);
    expect((await release(SLUG, b)).data).toEqual({ released: [] });
  });

  test("a waiting take returns as soon as the device is let go", async () => {
    const a = await ticket("First");
    const b = await ticket("Second");
    expect((await take(SLUG, a, ["leo-phone"])).data.ok).toBe(true);
    const waiting = take(SLUG, b, ["leo-phone"], 20_000);
    await until(async () => (await device("leo-phone")).waiting.length === 1, 5_000, "the second ticket to wait");
    const t0 = Date.now();
    await release(SLUG, a);
    const r = await waiting;
    expect(r.data).toEqual({ ok: true, names: ["leo-phone"] });
    expect(Date.now() - t0).toBeLessThan(5_000);
    await release(SLUG, b);
  });

  test("a name not on the list is added for one ticket at a time", async () => {
    const a = await ticket("Adds");
    expect((await take(SLUG, a, ["new-tablet"])).data).toEqual({ ok: true, names: ["new-tablet"] });
    expect(file().find((x) => x.name === "new-tablet")).toMatchObject({ name: "new-tablet", description: "", capacity: 1, addedByClaude: true });
    expect((await device("new-tablet")).addedByClaude).toBe(true);
    await release(SLUG, a);
    // The user looking at it makes it theirs.
    await d.api("POST", "/api/devices", { name: "new-tablet", description: "A tablet" });
    expect(file().find((x) => x.name === "new-tablet").addedByClaude).toBeUndefined();
  });

  test("take and release are only for the ticket's own run, with a known action and real names", async () => {
    const a = await ticket("Own run");
    const b = await ticket("Other");
    expect((await take(SLUG, a, ["leo-phone"], 0, `${SLUG}/${b}`)).status).toBe(403);
    expect((await d.api("POST", `/api/profiles/${SLUG}/tickets/${a}/devices`, { action: "take", names: ["leo-phone"] })).status).toBe(403);
    expect((await d.api("POST", `/api/profiles/${SLUG}/tickets/${a}/devices`, { action: "take", names: ["leo-phone"] }, { [RUN]: `${SLUG}/${a}`, [HUDDLE]: "t" })).status).toBe(403);
    expect((await d.api("POST", `/api/profiles/${SLUG}/tickets/${a}/devices`, { action: "grab", names: ["leo-phone"] }, { [RUN]: `${SLUG}/${a}` })).status).toBe(400);
    expect((await take(SLUG, a, [])).status).toBe(400);
    expect((await take(SLUG, a, ["Not A Name"])).status).toBe(400);
    expect((await device("leo-phone")).using).toEqual([]);
  });

  test("capacity: two tickets may hold a device with room for two", async () => {
    await d.api("POST", "/api/devices", { name: "emulators", capacity: 2 });
    const [a, b, c] = [await ticket("E1"), await ticket("E2"), await ticket("E3")];
    expect((await take(SLUG, a, ["emulators"])).data.ok).toBe(true);
    expect((await take(SLUG, b, ["emulators"])).data.ok).toBe(true);
    expect((await take(SLUG, c, ["emulators"])).data).toMatchObject({ ok: false, place: 1 });
    expect((await device("emulators")).using.map((u: any) => u.id).sort()).toEqual([a, b].sort());
    for (const t of [a, b, c]) await release(SLUG, t);
    expect(await device("emulators")).toMatchObject({ using: [], waiting: [] });
  });

  test("quirk: the place in line counts every waiting request, also those for other devices", async () => {
    await d.api("POST", "/api/devices", { name: "dev-a" });
    await d.api("POST", "/api/devices", { name: "dev-b" });
    const [ha, hb, wa, wb] = [await ticket("Holds A"), await ticket("Holds B"), await ticket("Waits A"), await ticket("Waits B")];
    expect((await take(SLUG, ha, ["dev-a"])).data.ok).toBe(true);
    expect((await take(SLUG, hb, ["dev-b"])).data.ok).toBe(true);
    expect((await take(SLUG, wa, ["dev-a"])).data).toMatchObject({ ok: false, place: 1 });
    expect((await take(SLUG, wb, ["dev-b"])).data).toMatchObject({ ok: false, place: 2 });
    for (const t of [ha, hb, wa, wb]) await release(SLUG, t);
  });

  test("the board lets go of a ticket's devices when its run ends, and the next in line gets them", async () => {
    const r = await ticket("Runs with the phone");
    const next = await ticket("Next in line");
    await startRun(r);
    expect((await take(SLUG, r, ["leo-phone"])).data.ok).toBe(true);
    expect((await take(SLUG, next, ["leo-phone"], 0)).data.ok).toBe(false);
    await stopRun(r);
    await until(async () => (await device("leo-phone")).using.map((u: any) => u.id).join() === next, 10_000, "the device to pass on");
    expect((await getTicket(r)).devices).toBe(null);
    await release(SLUG, next);
  }, 60_000);

  test("DELETE removes a device nobody uses; refused while used or waited for", async () => {
    const a = await ticket("Blocks delete");
    await take(SLUG, a, ["leo-phone"]);
    expect((await d.api("DELETE", "/api/devices/leo-phone")).status).toBe(409);
    await release(SLUG, a);
    const r = await d.api("DELETE", "/api/devices/leo-phone");
    expect(r.status).toBe(200);
    expect(r.data.map((x: any) => x.name)).not.toContain("leo-phone");
    expect(file().map((x) => x.name)).not.toContain("leo-phone");
    expect((await d.api("DELETE", "/api/devices/leo-phone")).status).toBe(404);
  });
});

describe("terminal (WebSocket)", () => {
  /** A terminal socket that collects text output and JSON control messages. */
  async function openShell(query: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${d.port}/api/profiles/${SLUG}/shell?${query}`, { headers: { origin: d.url } } as any);
    ws.binaryType = "arraybuffer";
    const s = { ws, out: "", control: [] as any[] };
    const dec = new TextDecoder();
    ws.onmessage = (e) => {
      if (typeof e.data === "string") s.control.push(JSON.parse(e.data));
      else s.out += dec.decode(new Uint8Array(e.data as ArrayBuffer));
    };
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WebSocket failed to open"));
    });
    return s;
  }
  const send = (ws: WebSocket, msg: unknown) => ws.send(JSON.stringify(msg));

  test("errors before the upgrade: no upgrade 400, bad ticket id 400, unknown ticket 404", async () => {
    const base = `/api/profiles/${SLUG}/shell`;
    expect((await d.api("GET", base, undefined, origin())).status).toBe(400);
    const bad = await d.api("GET", `${base}?ticket=${encodeURIComponent("../x")}`, undefined, origin());
    expect(bad.status).toBe(400);
    const unknown = await d.api("GET", `${base}?ticket=t_20990101_zzzz`, undefined, origin());
    expect(unknown.status).toBe(404);
    expect(typeof unknown.data.error).toBe("string");
  });

  test("a ticket without a copy of the folder gets a shell in the board folder; resize, exit and restart", async () => {
    const t = await ticket("Terminal");
    const s = await openShell(`ticket=${t}&cols=5000&rows=0`);
    send(s.ws, { type: "input", data: "printf 'dir=%s\\n' \"$(pwd -P)\"; stty size\n" });
    await until(() => s.out.includes(`dir=${realpathSync(d.project)}`), 10_000, "pwd in the board folder");
    // cols clamped to 1000; rows 0 is "not given", so 24.
    await until(() => /\b24 1000\b/.test(s.out), 10_000, "the clamped size");
    send(s.ws, { type: "resize", cols: 100, rows: 30 });
    send(s.ws, "not json");
    send(s.ws, { type: "unknown" });
    send(s.ws, { type: "input", data: "stty size\n" });
    await until(() => /\b30 100\b/.test(s.out), 10_000, "the new size");
    send(s.ws, { type: "input", data: "exit 3\n" });
    await until(() => s.control.find((m) => m.type === "exit"), 10_000, "the exit message");
    expect(s.control.find((m) => m.type === "exit")).toEqual({ type: "exit", code: 3 });
    send(s.ws, { type: "restart" });
    await until(() => s.control.some((m) => m.type === "reset"), 10_000, "the reset message");
    send(s.ws, { type: "input", data: "echo again-$((1+1))\n" });
    await until(() => s.out.includes("again-2"), 10_000, "the new shell's echo");
    s.ws.close();
  }, 40_000);

  test("one shell per folder is shared between tabs, scrollback first", async () => {
    const a = await openShell("cols=80&rows=24");
    send(a.ws, { type: "input", data: "echo shared-$((6*7))\n" });
    await until(() => a.out.includes("shared-42"), 10_000, "the first tab's echo");
    const b = await openShell("cols=80&rows=24");
    await until(() => b.out.includes("shared-42"), 10_000, "the scrollback in the second tab");
    send(b.ws, { type: "input", data: "echo from-b-$((2*2))\n" });
    await until(() => a.out.includes("from-b-4"), 10_000, "the second tab's input in the first tab");
    a.ws.close();
    b.ws.close();
  }, 30_000);
});
