/** The Chat page: its switch and home board, who may read and write, and a chat put together by time (contracts/api.md, "Chat page"). */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { chatPageOff, defaultId, fixtureBot, startRoomDaemon } from "./huddle-bots";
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
        chatPageOff(home);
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

  test("switched off, nothing is written", async () => {
    const r = await d.api("GET", "/api/chat-page");
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ on: false, home: null, homeName: null, chats: [], fresh: 0 });
    expect(readdirSync(file(""))).toEqual(["settings.json"]);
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
    // Where the news since the last look begins; the look itself moves it.
    const seenAt = async () => (await d.api("GET", "/api/chat-page")).data.chats[0].seenAt;
    expect(await seenAt()).toBeNull();
    const looked = Date.now();
    expect((await asUser(d.url, "POST", `${chat}/seen`, {})).status).toBe(200);
    expect(new Date(await seenAt()).toISOString()).toBe(await seenAt());
    expect(Date.parse(await seenAt())).toBeGreaterThanOrEqual(looked);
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

  /** A teammate's own chat: its rows (`assistant` null: cut off; the last one, `open`, still has its token) and the board's lines. */
  const seedChat = (handle: string, rows: { user: string; assistant: string | null; min: number }[], open: boolean, lines: object[]) => {
    const bot = fixtureBot(d, handle, { provider: "claude" }), dir = join(d.home, "profiles/one/chats"), turns = join(dir, `home${bot}.turns`);
    mkdirSync(turns, { recursive: true });
    const row = (r: (typeof rows)[number]) => ({ at: at(r.min + 2), user: r.user, assistant: r.assistant, provider: "claude", sourceMs: ms(r.min) });
    const done = open ? rows.slice(0, -1) : rows;
    done.forEach((r, i) => writeFileSync(join(turns, `${i + 1}.json`), JSON.stringify(row(r))));
    const last = open ? { homePending: { user: rows.at(-1)!.user, at: at(rows.at(-1)!.min), sourceMs: ms(rows.at(-1)!.min), token: "tok" } } : {};
    writeFileSync(join(dir, `home${bot}.json`), JSON.stringify({ id: `home${bot}`, botId: bot, ai: "claude", titleState: "home", createdAt: at(0), updatedAt: at(50), homeTurns: done.length, ...last }));
    mkdirSync(file(`one/${bot}`), { recursive: true });
    writeFileSync(file(`one/${bot}/2026-12.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return `/api/chat-page/chats/${bot}`;
  };
  const mark = (n: number, min: number, what: string, id: string | null, text = "") =>
    ({ uuid: `m${n}`, ms: ms(min), at: at(min), what, board: id && "one", ticketId: id, title: id ?? "", text, key: null });
  const read = async (path: string) => (await asUser(d.url, "GET", path)).data;

  test("a reply that was cut off keeps the tickets it made and what it saved, and none of the next reply's", async () => {
    const chat = seedChat("cut", [
      { user: "Make the menu", assistant: null, min: 10 }, { user: "And the hours", assistant: "Started.", min: 20 }, { user: "And the roses", assistant: null, min: 30 },
    ], true, [
      mark(1, 11, "handed", "t_menu"), mark(2, 12, "saved", null, "Menus go to Mia"), mark(3, 20, "handed", "t_hours"), mark(4, 31, "handed", "t_roses"), mark(5, 40, "asks", "t_roses", "Which red?"),
    ]);
    const marks = (l: any[]) => l.filter((e) => e.kind === "reply").map((e) => [e.text, e.tickets.map((t: any) => t.ticketId), e.saved, e.retry ?? null]);
    const all = [[null, ["t_menu"], "Menus go to Mia", null], ["Started.", ["t_hours"], null, null], [null, ["t_roses"], null, "tok"]];
    const page = await read(chat);
    expect(marks(page.entries)).toEqual(all);
    expect(Object.keys(page.tickets).sort()).toEqual(["one/t_hours", "one/t_menu", "one/t_roses"]);
    // Also when a page starts right between two replies.
    for (const limit of [1, 2, 3]) {
      const got: any[] = [];
      for (let before = ""; before !== null;) {
        const p = await read(`${chat}?limit=${limit}&before=${encodeURIComponent(before)}`);
        got.unshift(...p.entries);
        before = p.older;
      }
      expect(marks(got)).toEqual(all);
    }
  });

  test("a message found by search opens with up to 20 newer entries, and never ends on a question that has a reply", async () => {
    const words: Record<number, string> = { 2: " about zinnias", 14: " about tulips", 43: " about dahlias" };
    const rows = Array.from({ length: 45 }, (_, i) => ({ user: `Question ${i + 1}${words[i] ?? ""}`, assistant: `Reply ${i + 1}${i === 4 ? " with violets" : ""}`, min: i * 3 }));
    const chat = seedChat("finder", rows, false, [mark(1, 7, "handed", "t_zinnia")]);
    const open = async (q: string) => {
      const [hit] = (await read(`${chat}/search?q=${q}`)).hits;
      const { entries } = await read(`${chat}?before=${encodeURIComponent(hit.before)}`);
      return { entries, below: entries.slice(entries.findIndex((e: any) => e.uuid === hit.uuid) + 1), found: entries.some((e: any) => e.uuid === hit.uuid) };
    };
    const texts = (l: any[]) => l.map((e) => e.text);
    /** A question's reply and `more` questions with theirs. */
    const reads = (from: number, more: number) => [`Reply ${from}`, ...rows.slice(from, from + more).flatMap((r) => [r.user, r.assistant])];
    // Far back, over the search's own pages. The 20th entry below is a question: the page ends before it.
    const old = await open("zinnias");
    expect(old.found).toBe(true);
    expect(texts(old.below)).toEqual(reads(3, 9));
    expect(old.below[0].tickets.map((t: any) => t.ticketId)).toEqual(["t_zinnia"]);
    // Below a reply the 20th is a reply.
    expect(texts((await open("violets")).below)).toEqual(reads(5, 10).slice(1));
    // Its answer is the first entry of the search's second page: what is newer stands on the first.
    expect(texts((await open("tulips")).below)).toEqual(reads(15, 9));
    // Near the end: what there is.
    const fresh = await open("dahlias");
    expect(texts(fresh.below)).toEqual(["Reply 44", "Question 45", "Reply 45"]);
    expect(fresh.entries).toHaveLength(30);
  });

  test("older results: every hit after the starting point opens with what followed it too, and none is found twice", async () => {
    // Two messages sent while a reply was on its way stand above that reply; news stands between.
    const mins = (i: number) => (i === 24 || i === 25 ? 23 * 3 + 1 : i * 3);
    const rows = Array.from({ length: 45 }, (_, i) => ({ user: `Tart ${i + 1}`, assistant: `Reply ${i + 1}`, min: mins(i) }));
    const chat = seedChat("further", rows, false, [74, 75, 80, 200].map((min, i) => mark(i + 1, min, "done", "t_cake")));
    const all: any[] = [];
    for (let before = ""; before !== null;) {
      const p = await read(`${chat}?limit=60&before=${encodeURIComponent(before)}`);
      all.unshift(...p.entries);
      before = p.older;
    }
    expect(all).toHaveLength(94);
    for (const [q, count] of [["tart", 45], ["cake", 4], ["t", 49]] as const) {
      const hits: any[] = [];
      for (let from = ""; from !== null;) {
        const p = await read(`${chat}/search?q=${q}&from=${encodeURIComponent(from)}`);
        hits.push(...p.hits);
        from = p.next;
      }
      expect([q, hits.length, new Set(hits.map((h) => h.uuid)).size]).toEqual([q, count, count]);
      for (const hit of hits) {
        const at = all.findIndex((e) => e.uuid === hit.uuid);
        const below = all.slice(at + 1, at + 21);
        if (below.length === 20 && below[19].kind === "user") below.pop();
        const { entries } = await read(`${chat}?before=${encodeURIComponent(hit.before)}`);
        expect([hit.uuid, ...entries.slice(entries.findIndex((e: any) => e.uuid === hit.uuid) + 1).map((e: any) => e.uuid)]).toEqual([hit.uuid, ...below.map((e) => e.uuid)]);
      }
    }
  });

  test("a teammate without a chosen model says the one it runs on now: the board's, else the AI's usual one", async () => {
    const free = fixtureBot(d, "free", { provider: "claude" }), own = fixtureBot(d, "own", { provider: "claude", model: "sonnet" }), cody = fixtureBot(d, "cody", { provider: "codex" });
    const f = join(d.home, "profiles/one/profile.json"), was = readFileSync(f, "utf8");
    const settings = join(d.home, "../claude-config/settings.json"), had = existsSync(settings) ? readFileSync(settings, "utf8") : "{}";
    const runs = async () => { const l = (await read("/api/chat-page")).chats; return [free, own, cody].map((b) => l.find((c: any) => c.bot === b).runsOn); };
    const chosen = { ai: "claude", model: "sonnet", modelLabel: expect.stringContaining("Sonnet") };
    const [none, mine] = await runs();
    expect(none).toEqual({ ai: "claude", aiName: "Claude", model: null, effort: null, modelLabel: expect.anything() });
    expect(mine).toMatchObject(chosen);
    try {
      writeFileSync(f, JSON.stringify({ ...JSON.parse(was), model: "opus", codexModel: "gpt-6.1-sol" }));
      const got = await until(async () => { const r = await runs(); return r[0].model ? r : null; }, 5_000, "the board's model");
      expect(got[0]).toMatchObject({ ai: "claude", model: "opus", modelLabel: expect.stringContaining("Opus"), modelDefault: true });
      expect(got[1]).toMatchObject(chosen);
      expect(got[1]).not.toHaveProperty("modelDefault");
      expect(got[2]).toMatchObject({ ai: "codex", model: "gpt-6.1-sol", modelDefault: true });
      // Without one: Claude Code's own, which it names by its full id.
      writeFileSync(f, was);
      writeFileSync(settings, JSON.stringify({ ...JSON.parse(had), model: "claude-opus-5-6" }));
      const usual = await until(async () => { const r = await runs(); return r[0].model === "claude-opus-5-6" ? r[0] : null; }, 5_000, "Claude's usual model");
      expect(usual).toMatchObject({ modelLabel: "Claude Opus 5.6", modelDefault: true });
    } finally { writeFileSync(f, was); writeFileSync(settings, had); }
  });
});
