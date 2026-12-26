/** The Chat page: its switch and home board, who may read and write, and a chat put together by time (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { defaultId, fixtureBot, startRoomDaemon } from "./huddle-bots";
import { asUser } from "./user-browser";

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 8, min)).toISOString();
const ms = (min: number) => Date.parse(at(min));

describe("the Chat page", () => {
  let d: Daemon;
  const file = (n: string) => join(d.home, "chat-page", n);
  const chat = `/api/chat-page/chats/${defaultId}`;
  const ticket = (home: string, slug: string, id: string, title: string, fields: string) => {
    const dir = join(home, "profiles", slug, "tickets", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ticket.md"), `---\nid: ${id}\ntitle: ${title}\ncreatedAt: ${at(0)}\nupdatedAt: ${at(5)}\norder: 1\nmode: auto\n${fields}\n---\n`);
  };
  beforeAll(async () => {
    d = await startRoomDaemon({
      before({ home, project }) {
        for (const [i, slug] of ["one", "two"].entries()) {
          mkdirSync(join(home, "profiles", slug), { recursive: true });
          writeFileSync(join(home, "profiles", slug, "profile.json"), JSON.stringify({ name: slug.toUpperCase(), slug, path: project, baseBranch: "main", createdAt: `2026-09-0${i + 1}T08:00:00.000Z` }));
        }
        // The same id on two boards.
        ticket(home, "one", "t_20261201_same", "Cakes", "status: review\noutcome: blocked");
        ticket(home, "two", "t_20261201_same", "Roses", `status: done\ndoneAt: ${at(5)}`);
      },
    });
  });
  afterAll(() => d.stop());

  test("it is off at first, and nothing is written", async () => {
    const r = await d.api("GET", "/api/chat-page");
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ on: false, home: "one", homeName: "ONE", chats: [], fresh: 0 });
    expect(existsSync(file(""))).toBe(false);
    expect((await asUser(d.url, "GET", chat)).status).toBe(409);
  });

  test("the switch and the home board, and a wrong part changes nothing", async () => {
    const patch = (b: unknown) => d.api("PATCH", "/api/chat-page", b);
    expect((await patch({ on: "yes" })).status).toBe(400);
    expect((await patch({ on: true, home: "nope" })).status).toBe(404);
    expect((await d.api("GET", "/api/chat-page")).data.on).toBe(false);
    expect((await d.api("PATCH", "/api/chat-page", { on: true }, { "x-ckanban-run": "one/t_20261201_none" })).status).toBe(403);
    const r = await patch({ on: true, home: "two" });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ on: true, home: "two", homeName: "TWO", chats: [{ bot: defaultId, label: "Pip", main: true, last: null, fresh: 0, running: false }] });
    expect(JSON.parse(readFileSync(file("settings.json"), "utf8"))).toEqual({ on: true, home: "two" });
    await patch({ home: "one" });
  });

  test("a chat is the user's alone, to read and to write", async () => {
    const run = { "x-ckanban-run": "one/t_20261201_same" };
    expect((await d.api("GET", chat, undefined, run)).status).toBe(403);
    expect((await d.api("POST", `${chat}/messages`, { text: "Hi" }, run)).status).toBe(403);
    expect((await d.api("POST", `${chat}/messages`, { text: "Hi" }, { "x-ckanban-quick-chat": `home${defaultId}` })).status).toBe(403);
    // Passing on an answer is the teammate's own, from its reply in this chat.
    expect((await asUser(d.url, "POST", `${chat}/answer`, { board: "one", ticketId: "t_20261201_same" })).status).toBe(403);
    expect((await asUser(d.url, "GET", chat)).data).toMatchObject({ chat: null, entries: [], older: null, tickets: {} });
    expect((await asUser(d.url, "GET", `/api/chat-page/chats/${"b".repeat(32)}`)).status).toBe(404);
  });

  test("messages and the board's lines stand by time, page by page, each once", async () => {
    const turns = join(d.home, "profiles/one/chats", `home${defaultId}.turns`);
    mkdirSync(turns, { recursive: true });
    for (const n of [1, 2, 3]) writeFileSync(join(turns, `${n}.json`), JSON.stringify({ at: at(n * 10 + 2), user: `Question ${n}`, assistant: `Reply ${n}`, provider: "claude", sourceMs: ms(n * 10) }));
    writeFileSync(join(turns, "../", `home${defaultId}.json`), JSON.stringify({ id: `home${defaultId}`, botId: defaultId, ai: "claude", titleState: "home", createdAt: at(0), updatedAt: at(33), homeTurns: 3 }));
    const line = (n: number, min: number, what: string, board: string | null, text = "") =>
      ({ uuid: `l${n}`, ms: ms(min), at: at(min), what, board, ticketId: board && "t_20261201_same", title: board === "one" ? "Cakes" : "Roses", text, key: null });
    mkdirSync(file(`one/${defaultId}`), { recursive: true });
    writeFileSync(file(`one/${defaultId}/2026-12.jsonl`), [
      line(1, 11, "handed", "one"), line(2, 11, "handed", "two"), line(3, 15, "stuck", "one"), line(4, 21, "saved", null, "Cakes first"),
      line(5, 25, "done", "two"), line(6, 40, "reminder", null, "Call the printer"),
    ].map((l) => JSON.stringify(l)).join("\n") + "\n{\"cut off");

    const all = (await asUser(d.url, "GET", chat)).data;
    const says = (e: any) => e.kind === "news" ? `${e.what} ${e.title}` : e.text;
    expect(all.entries.map(says)).toEqual(["Question 1", "Reply 1", "stuck Cakes", "Question 2", "Reply 2", "done Roses", "Question 3", "Reply 3", "Call the printer"]);
    expect(all.older).toBe(null);
    expect(all.entries[1].tickets.map((t: any) => t.board)).toEqual(["one", "two"]);
    expect(all.entries[4]).toMatchObject({ saved: "Cakes first", tickets: [] });
    expect(all.tickets["one/t_20261201_same"]).toMatchObject({ title: "Cakes", state: "stuck", boardName: "ONE" });
    expect(all.tickets["two/t_20261201_same"]).toMatchObject({ title: "Roses", state: "done" });

    const got: string[] = [];
    let before: string | null = null;
    for (let i = 0; i < 9; i++) {
      const p: any = (await asUser(d.url, "GET", `${chat}?limit=2${before ? `&before=${encodeURIComponent(before)}` : ""}`)).data;
      got.unshift(...p.entries.map(says));
      before = p.older;
      if (!before) break;
    }
    expect(got).toEqual(all.entries.map(says));
  });

  test("new lines count until the user has seen the chat, and a deleted ticket says so", async () => {
    expect((await asUser(d.url, "GET", "/api/chat-page")).data).toMatchObject({ fresh: 3, chats: [{ fresh: 3, last: { from: "board", what: "reminder", text: "Call the printer" } }] });
    expect((await asUser(d.url, "POST", `${chat}/seen`, {})).status).toBe(200);
    expect((await d.api("GET", "/api/chat-page")).data.fresh).toBe(0);
    expect((await asUser(d.url, "DELETE", "/api/profiles/two/tickets/t_20261201_same")).status).toBeLessThan(300);
    expect((await asUser(d.url, "GET", chat)).data.tickets["two/t_20261201_same"]).toMatchObject({ state: "gone", title: null });
  });

  test("all tickets of every board, with the chat that handed them out", async () => {
    expect((await d.api("GET", "/api/chat-page/tickets")).status).toBe(400);
    writeFileSync(file("handed.json"), JSON.stringify({ one: { "one/t_20261201_same": { bot: defaultId, at: at(11) } } }));
    const r = await d.api("GET", `/api/chat-page/tickets?since=${encodeURIComponent(at(1))}`);
    expect(r.data.tickets).toEqual([expect.objectContaining({ board: "one", id: "t_20261201_same", state: "stuck", by: defaultId, runsOn: null })]);
  });

  test("every teammate is in the list with what it runs on: main, chats, then the quiet ones by handle; a hidden one is not", async () => {
    const zoe = fixtureBot(d, "zoe", { provider: "codex", model: "gpt-6.1-sol", effort: "high" }), ada = fixtureBot(d, "ada", { provider: "claude", model: "sonnet" });
    const rex = fixtureBot(d, "rex", { provider: "claude" }), hid = fixtureBot(d, "hid", { provider: "claude" });
    const f = join(d.home, "bots-v1/active/index.json");
    const hide = (hidden: string[]) => { const l = JSON.parse(readFileSync(f, "utf8")); writeFileSync(f, JSON.stringify({ ...l, revision: l.revision + 1, routing: { core: defaultId, boards: {}, hidden } })); };
    hide([hid]);
    for (const bot of [rex, hid]) {
      mkdirSync(file(`one/${bot}`), { recursive: true });
      writeFileSync(file(`one/${bot}/2026-12.jsonl`), JSON.stringify({ uuid: bot, ms: ms(1), at: at(1), what: "reminder", board: null, ticketId: null, title: "", text: "Old news", key: null }) + "\n");
    }
    const list = async () => (await asUser(d.url, "GET", "/api/chat-page")).data.chats;
    const chats = await list();
    expect(chats.map((c: any) => c.handle)).toEqual(["pip", "rex", "ada", "zoe"]);
    expect(chats[2]).toMatchObject({ bot: ada, last: null, fresh: 0, runsOn: { ai: "claude", aiName: "Claude", model: "sonnet", effort: null, modelLabel: expect.stringContaining("Sonnet") } });
    expect(chats[3].runsOn).toMatchObject({ ai: "codex", model: "gpt-6.1-sol", effort: "high" });
    // The same words as the Team list's.
    const team = (await d.api("GET", "/api/profiles/one/teammates")).data.teammates;
    expect(chats.map((c: any) => c.runsOn)).toEqual(chats.map((c: any) => team.find((t: any) => t.botId === c.bot).runsOn));
    // An old page's Add and Take off still answer, and what they saved stays.
    expect((await asUser(d.url, "PUT", `/api/chat-page/chats/${zoe}`, {})).data.chats).toHaveLength(4);
    expect((await asUser(d.url, "DELETE", `/api/chat-page/chats/${zoe}`)).data.chats).toHaveLength(4);
    hide([]);
    expect((await list()).find((c: any) => c.bot === hid)).toMatchObject({ last: { text: "Old news" } });
  });

  test("a damaged list of the home board's own models leaves the teammates in the list", async () => {
    const dir = join(d.home, "bots-v1/active/backup/profiles/one");
    const had = (await d.api("GET", "/api/chat-page")).data.chats.map((c: any) => c.bot);
    const f = join(dir, "scope.json"), was = existsSync(f) ? readFileSync(f, "utf8") : null;
    mkdirSync(dir, { recursive: true });
    writeFileSync(f, "{bro");
    try {
      const r = await d.api("GET", "/api/chat-page");
      expect(r.status).toBe(200);
      expect(r.data.chats.map((c: any) => c.bot)).toEqual(had);
    } finally { if (was === null) rmSync(dir, { recursive: true }); else writeFileSync(f, was); }
  });

  test("the page's own main teammate: chosen, kept over a restart, the default one while it is hidden; tickets' default stays", async () => {
    const ada = fixtureBot(d, "ada"), f = join(d.home, "bots-v1/active/index.json");
    const hide = (hidden: string[]) => { const l = JSON.parse(readFileSync(f, "utf8")); writeFileSync(f, JSON.stringify({ ...l, revision: l.revision + 1, routing: { ...l.routing, hidden } })); };
    const mains = async () => (await asUser(d.url, "GET", "/api/chat-page")).data.chats.filter((c: any, i: number) => c.main || !i).map((c: any) => c.handle);
    const saved = () => JSON.parse(readFileSync(file("settings.json"), "utf8"));
    const team = async () => (await d.api("GET", "/api/profiles/one/teammates")).data.default;
    const before = saved(), usual = await team();
    const patch = (b: unknown, h?: Record<string, string>) => d.api("PATCH", "/api/chat-page", b, h);
    expect((await patch({ main: "f".repeat(32), home: "two" })).status).toBe(404);
    expect((await patch({ main: 5 })).status).toBe(400);
    expect((await patch({ main: ada }, { "x-ckanban-run": "one/t_20261201_none" })).status).toBe(403);
    expect(saved()).toEqual(before);
    expect((await patch({ main: ada })).data.chats[0]).toMatchObject({ bot: ada, main: true });
    expect(saved()).toEqual({ ...before, main: ada });
    d.kill();
    await d.exited();
    await d.respawn();
    expect(await mains()).toEqual(["ada"]);
    hide([ada]);
    expect(await mains()).toEqual(["pip"]);
    expect((await patch({ main: ada })).status).toBe(404);
    expect((await patch({ home: "one" })).status).toBe(200);
    expect(saved()).toEqual({ ...before, main: ada });
    hide([]);
    expect(await mains()).toEqual(["ada"]);
    expect(await team()).toBe(usual);
    expect((await patch({ main: defaultId })).status).toBe(200);
    expect(await mains()).toEqual(["pip"]);
  }, 40_000);

  test("a ticket says what it runs on only when that isn't its teammate's model", async () => {
    const ada = fixtureBot(d, "ada");
    const make = (id: string, fields: string) => ticket(d.home, "one", id, id, `status: review\noutcome: blocked\nteammate: ${ada}\n${fields}`);
    make("t_20261202_copy", "provider: claude\nmodel: sonnet");
    make("t_20261202_own", "provider: claude\nmodel: opus\neffort: high");
    make("t_20261202_plain", "provider: claude");
    // It began while its teammate ran on another AI, and goes on there.
    make("t_20261202_was", "provider: codex\nconversationProvider: codex\nsessionId: s1\nsessionStarted: true");
    // Not begun yet: it goes along with its teammate.
    make("t_20261202_moves", "provider: codex\nmodel: gpt-6.1-sol");
    const got = await until(async () => {
      const l = (await d.api("GET", `/api/chat-page/tickets?since=${encodeURIComponent(at(1))}`)).data.tickets.filter((t: any) => t.id.startsWith("t_20261202"));
      return l.length === 5 ? Object.fromEntries(l.map((t: any) => [t.id.slice(11), t.runsOn])) : null;
    }, 15_000, "the tickets");
    expect(got).toEqual({
      copy: null, plain: null, moves: null,
      own: { ai: "claude", aiName: "Claude", model: "opus", effort: "high", modelLabel: expect.stringContaining("Opus") },
      was: expect.objectContaining({ ai: "codex", model: null }),
    });
  });
});
