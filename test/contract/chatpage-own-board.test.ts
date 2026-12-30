/** The Chat page on every install, and each teammate's own hidden board (contracts/api.md, "Chat page" and "A teammate's own board"). */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { defaultId, fixtureBot, startRoomDaemon } from "./huddle-bots";
import { startMcp } from "./mcp";
import { asUser, MANY_USER_REQUESTS_MS } from "./user-browser";

const own = (bot = defaultId) => `teammate-${bot}`;
const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 8, min)).toISOString();
const settings = (home: string) => JSON.parse(readFileSync(join(home, "chat-page/settings.json"), "utf8"));
const record = (home: string, slug: string) => JSON.parse(readFileSync(join(home, "profiles", slug, "profile.json"), "utf8"));
const slugs = async (d: Daemon, all = false) => (await d.api("GET", `/api/profiles${all ? "?teammates=1" : ""}`)).data.map((p: any) => p.slug);

function board(home: string, project: string, slug: string, month: number) {
  const path = join(project, slug);
  mkdirSync(path, { recursive: true });
  mkdirSync(join(home, "profiles", slug), { recursive: true });
  writeFileSync(join(home, "profiles", slug, "profile.json"), JSON.stringify({ name: slug.toUpperCase(), slug, path, baseBranch: "", createdAt: `2026-0${month}-01T08:00:00.000Z` }));
}
function ticket(home: string, slug: string, id: string, title: string, fields: string) {
  const dir = join(home, "profiles", slug, "tickets", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ticket.md"), `---\nid: ${id}\ntitle: ${title}\ncreatedAt: ${at(0)}\nupdatedAt: ${at(5)}\norder: 1\nmode: auto\n${fields}\n---\n`);
}
const saved = (home: string, v: unknown) => { mkdirSync(join(home, "chat-page"), { recursive: true }); writeFileSync(join(home, "chat-page/settings.json"), JSON.stringify(v)); };
/** Two boards; `seed` adds to the data folder. */
const withBoards = (seed?: (home: string, project: string) => void) => startRoomDaemon({
  before({ home, project }) { board(home, project, "one", 1); board(home, project, "two", 2); seed?.(home, project); },
});

describe("a new install", () => {
  test("the page is on, its chats live on the main teammate's own board, and a message is answered before there is a board", async () => {
    const d = await startRoomDaemon({ env: { CKANBAN_TICK_MS: "200" } });
    try {
      const v = (await asUser(d.url, "GET", "/api/chat-page")).data;
      expect(v).toMatchObject({ on: true, home: own(), homeName: "Pip's board", chats: [{ bot: defaultId, main: true, homeBoard: null }] });
      expect(settings(d.home)).toEqual({ home: own() });
      expect(await slugs(d)).toEqual([]);
      const [p] = (await d.api("GET", "/api/profiles?teammates=1")).data;
      expect(p).toMatchObject({ slug: own(), name: "Pip's board", ofTeammate: defaultId, workspace: "folder", pathExists: true });
      // Its folder is a plain one in the data folder, not the one with the teammate's instructions.
      expect(p.path).toBe(join(d.home, "teammate-boards", own()));
      const sent = await asUser(d.url, "POST", `/api/chat-page/chats/${defaultId}/messages`, { text: "Hello", typed: true });
      expect(sent.status, sent.text).toBe(202);
      const reply = await until(async () => (await asUser(d.url, "GET", `/api/chat-page/chats/${defaultId}`)).data.entries.find((e: any) => e.kind === "reply" && e.text), 30_000, "the answer");
      expect(reply.incomplete).toBeUndefined();
    } finally { await d.stop(); }
  }, MANY_USER_REQUESTS_MS);

  test("nobody there yet: the first teammate can come in without a board, and the chat works from then on", async () => {
    const d = await startDaemon();
    try {
      expect((await d.api("GET", "/api/chat-page")).data).toEqual({ on: true, home: null, homeName: null, chats: [], fresh: 0 });
      expect((await d.api("GET", "/api/profiles/~/teammates")).data).toMatchObject({ needsFirst: true, teammates: [] });
      expect((await d.api("GET", "/api/profiles/~/teammate-gallery")).status).toBe(200);
      const made = await asUser(d.url, "POST", "/api/profiles/~/teammates/first", { ai: "claude", name: "Mia" });
      expect(made.status, made.text).toBe(201);
      const v = await until(async () => { const { data } = await d.api("GET", "/api/chat-page"); return data.home && data; }, 10_000, "the chats' place");
      expect(v).toMatchObject({ homeName: "Mia's board", chats: [{ label: "Mia", main: true }] });
      expect(await slugs(d)).toEqual([]);
      // Nothing else answers for a board that isn't one.
      expect((await d.api("POST", "/api/profiles/~/tickets", { title: "x" })).status).toBe(404);
      expect((await d.api("GET", "/api/profiles/~/tickets")).status).toBe(404);
    } finally { await d.stop(); }
  }, MANY_USER_REQUESTS_MS);

  test("boards but a page that was never switched on count as new, and what waits already is no news", async () => {
    const d = await withBoards((home) => { ticket(home, "one", "t_20261201_wait", "Cakes", "status: review\noutcome: blocked"); });
    try {
      expect((await d.api("GET", "/api/chat-page")).data).toMatchObject({ on: true, home: own(), fresh: 0 });
      await until(() => existsSync(join(d.home, "chat-page/others.json")), 10_000, "the first look");
      await Bun.sleep(7_000);
      expect((await d.api("GET", "/api/chat-page")).data.fresh).toBe(0);
      expect((await asUser(d.url, "GET", `/api/chat-page/chats/${defaultId}`)).data.entries).toEqual([]);
      // Another main teammate later moves no chat.
      const ada = fixtureBot(d, "ada", { provider: "claude" });
      expect((await d.api("PATCH", "/api/chat-page", { main: ada })).data).toMatchObject({ home: own() });
      expect(await slugs(d, true)).toEqual(["one", "two", own()]);
    } finally { await d.stop(); }
  }, MANY_USER_REQUESTS_MS);
});

describe("an install from before", () => {
  test("switched off stays off, and makes no board", async () => {
    const d = await withBoards((home) => saved(home, { on: false, home: "two" }));
    try {
      expect((await d.api("GET", "/api/chat-page")).data).toMatchObject({ on: false, home: "two", chats: [] });
      expect(settings(d.home)).toEqual({ on: false, home: "two" });
      expect(await slugs(d, true)).toEqual(["one", "two"]);
      // On again: back where the chats are.
      expect((await d.api("PATCH", "/api/chat-page", { on: true })).data).toMatchObject({ on: true, home: "two" });
    } finally { await d.stop(); }
  });

  test("switched on, the chats stay where they are, also when their board was never picked; a deleted board's go to the main teammate's own", async () => {
    const d = await withBoards((home) => {
      saved(home, { on: true, main: defaultId });
      const turns = join(home, "profiles/one/chats", `home${defaultId}.turns`);
      mkdirSync(turns, { recursive: true });
      writeFileSync(join(turns, "1.json"), JSON.stringify({ at: at(2), user: "Old question", assistant: "Old reply", provider: "claude", sourceMs: Date.parse(at(1)) }));
      writeFileSync(join(turns, "..", `home${defaultId}.json`), JSON.stringify({ id: `home${defaultId}`, botId: defaultId, ai: "claude", titleState: "home", createdAt: at(0), updatedAt: at(2), homeTurns: 1 }));
    });
    try {
      expect((await d.api("GET", "/api/chat-page")).data).toMatchObject({ on: true, home: "one", homeName: "ONE" });
      expect(settings(d.home)).toEqual({ on: true, main: defaultId, home: "one" });
      expect((await asUser(d.url, "GET", `/api/chat-page/chats/${defaultId}`)).data.entries.map((e: any) => e.text)).toEqual(["Old question", "Old reply"]);
      expect(await slugs(d, true)).toEqual(["one", "two"]);
      expect((await asUser(d.url, "DELETE", "/api/profiles/one")).status).toBe(204);
      expect((await d.api("GET", "/api/chat-page")).data).toMatchObject({ home: own(), homeName: "Pip's board" });
    } finally { await d.stop(); }
  }, MANY_USER_REQUESTS_MS);
});

describe("a teammate's own board", () => {
  let d: Daemon, ada: string;
  const on = (bot: string) => `/api/profiles/${own(bot)}`;
  beforeAll(async () => {
    d = await withBoards((home) => saved(home, { on: true, home: "one" }));
    ada = fixtureBot(d, "ada", { provider: "claude" }, "Ada");
  });
  afterAll(() => d.stop());

  test("is made with its first ticket, once when several come together", async () => {
    expect(await slugs(d, true)).toEqual(["one", "two"]);
    expect((await d.api("GET", `${on(ada)}/tickets`)).status).toBe(404);
    const made = await Promise.all([1, 2, 3, 4, 5].map((n) => d.api("POST", `${on(ada)}/tickets`, { title: `Phone plan ${n}` })));
    expect(made.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect(await slugs(d, true)).toEqual(["one", "two", own(ada)]);
    expect(await slugs(d)).toEqual(["one", "two"]);
    expect((await d.api("GET", `${on(ada)}/tickets?scope=list`)).data.tickets).toHaveLength(5);
    // Nobody by that id: no board.
    expect((await d.api("POST", `${on("c".repeat(32))}/tickets`, { title: "x" })).status).toBe(404);
  });

  test("a job that fits no board, given in a chat, lands there and on no real board", async () => {
    // The chats are kept on "one": without a board named, the ticket still goes to the teammate's own.
    const mcp = await startMcp(d, { env: { CKANBAN_QUICK_CHAT: `one/home${ada}` } });
    try {
      const boards = (await mcp.call("list_profiles", {})).text;
      expect(boards).toContain(own(ada));
      expect(boards).toContain("Ada's board");
      expect(boards).toContain("fits no other board");
      const made = await mcp.call("create_ticket", { title: "Compare three phone plans" });
      expect(made.isError, made.text).toBeFalsy();
      const all = (await mcp.call("list_tickets", { allBoards: true, query: "Compare" })).text;
      expect(all).toContain(own(ada));
      expect((await d.api("GET", "/api/profiles/one/tickets?scope=list")).data.tickets).toEqual([]);
      const id = /t_\d{8}_\w{4}/.exec(made.text)![0];
      expect((await mcp.call("get_ticket", { id, profile: own(ada) })).text).toContain("Compare three phone plans");
      expect((await mcp.call("update_ticket", { id, profile: own(ada), title: "Compare four phone plans" })).isError).toBeFalsy();
    } finally { await mcp.close(); }
    // For a teammate whose board isn't there yet the list says so all the same.
    const pip = await startMcp(d, { env: { CKANBAN_QUICK_CHAT: `one/home${defaultId}` } });
    try {
      expect((await pip.call("list_profiles", {})).text).toContain(own());
      expect((await pip.call("create_ticket", { title: "By slug", profile: own() })).isError).toBeFalsy();
      expect(await slugs(d, true)).toContain(own());
    } finally { await pip.close(); }
  }, MANY_USER_REQUESTS_MS);

  test("its tickets show with the board's name in search, the Inbox and the Chat page", async () => {
    const { id } = (await d.api("POST", `${on(ada)}/tickets`, { title: "Travel insurance" })).data;
    expect((await asUser(d.url, "PATCH", `${on(ada)}/tickets/${id}`, { status: "review" })).status).toBe(200);
    await until(async () => (await d.api("GET", "/api/inbox")).data.some((t: any) => t.id === id), 10_000, "the Inbox");
    expect((await d.api("GET", "/api/inbox")).data.find((t: any) => t.id === id)).toMatchObject({ profile: own(ada), profileName: "Ada's board" });
    expect((await d.api("GET", "/api/tickets?scope=open")).data.find((t: any) => t.id === id)).toMatchObject({ profileName: "Ada's board" });
    expect((await d.api("GET", `/api/chat-page/tickets?since=${encodeURIComponent(at(0))}`)).data.tickets.find((t: any) => t.id === id)).toMatchObject({ boardName: "Ada's board" });
  }, 60_000);

  test("nobody deletes, renames, moves or reorders it; its other settings can change", async () => {
    const refused = async (r: Promise<{ status: number; data: any }>) => {
      const { status, data } = await r;
      expect(status).toBe(409);
      expect(data.error).toMatch(/^Ada's board can't be .+\.$/);
    };
    await refused(asUser(d.url, "DELETE", on(ada)));
    await refused(asUser(d.url, "DELETE", `${on(ada)}?force=1`));
    await refused(d.api("DELETE", on(ada)));
    await refused(asUser(d.url, "PATCH", on(ada), { name: "Mine" }));
    await refused(asUser(d.url, "PATCH", on(ada), { path: join(d.home, "..", "project") }));
    await refused(asUser(d.url, "PATCH", on(ada), { lessUsed: true }));
    await refused(asUser(d.url, "PUT", "/api/profiles", { board: own(ada), order: [own(ada), "one", "two"] }));
    const mcp = await startMcp(d, { env: { CKANBAN_QUICK_CHAT: `one/home${ada}` } });
    try {
      const r = await mcp.call("update_board", { profile: own(ada), settings: { name: "Mine" } });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("can't be renamed");
    } finally { await mcp.close(); }
    // Another board's move leaves it out of the saved order.
    expect((await asUser(d.url, "PUT", "/api/profiles", { board: "two", order: ["two", "one"] })).data.order).toEqual(["two", "one"]);
    expect((await asUser(d.url, "PATCH", on(ada), { name: "Ada's board", stallMinutes: 7 })).status).toBe(200);
    expect(record(d.home, own(ada))).toMatchObject({ name: "Ada's board", stallMinutes: 7, ofTeammate: ada });
  }, MANY_USER_REQUESTS_MS);

  test("it is no home board and not in Dreaming's list", async () => {
    const r = await asUser(d.url, "POST", `/api/profiles/one/bot-homes/${ada}/home`, { homeBoard: own(ada) });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect((await d.api("GET", "/api/dreaming")).data.settings.boards.map((b: any) => b.slug).sort()).toEqual(["one", "two"]);
  });

  test("a new name of the teammate is the board's new name", async () => {
    const home = `/api/profiles/one/bot-homes/${ada}`;
    const { revision, profile } = (await asUser(d.url, "POST", home, {})).data;
    const next = { ...profile, label: "Adele" };
    const confirm = (await asUser(d.url, "POST", `${home}/preview`, { revision, profile: next })).data;
    expect((await asUser(d.url, "POST", `${home}/save`, { revision, profile: next, confirm })).status).toBe(200);
    await until(() => record(d.home, own(ada)).name === "Adele's board", 10_000, "the board's new name");
  }, MANY_USER_REQUESTS_MS);

  test("its files gone, it comes back empty, with its folder", async () => {
    rmSync(join(d.home, "profiles", own(ada)), { recursive: true });
    rmSync(join(d.home, "teammate-boards", own(ada)), { recursive: true });
    const r = await d.api("POST", `${on(ada)}/tickets`, { title: "After the loss" });
    expect(r.status, r.text).toBe(201);
    expect((await d.api("GET", `${on(ada)}/tickets?scope=list`)).data.tickets.map((t: any) => t.title)).toEqual(["After the loss"]);
    expect(statSync(join(d.home, "teammate-boards", own(ada))).isDirectory()).toBe(true);
  });

  test("the teammate taken off the list, its board and tickets stay", async () => {
    const { coreRevision: revision } = (await d.api("GET", "/api/profiles/one/teammates")).data;
    const r = await asUser(d.url, "POST", "/api/profiles/one/teammates/manage", { action: "hide", name: ada, scope: "global", revision });
    expect(r.status, r.text).toBe(200);
    expect(await slugs(d, true)).toContain(own(ada));
    expect((await d.api("GET", `${on(ada)}/tickets?scope=list`)).data.tickets).toHaveLength(1);
    expect((await d.api("POST", `${on(ada)}/tickets`, { title: "Still a board" })).status).toBe(201);
    expect((await asUser(d.url, "DELETE", on(ada))).status).toBe(409);
  }, MANY_USER_REQUESTS_MS);
});
