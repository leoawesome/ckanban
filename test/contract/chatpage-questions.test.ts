/** A teammate's saved questions under Needs you: saved from its reply, answered once also days later, put off, dismissed, closed (contracts/api.md, "Saved questions"). */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { readJsonl } from "./files";
import { defaultId, startRoomDaemon } from "./huddle-bots";
import { startMcp } from "./mcp";
import { asUser, MANY_USER_REQUESTS_MS } from "./user-browser";

const chat = `/api/chat-page/chats/${defaultId}`;
const all = "/api/chat-page/questions";
const DRAFT = "Hi Nora, yes, 40 lemon tarts for Saturday.\nThe price is 120 euro.";
const NORA = { title: "Reply to Nora about the tarts", question: "Shall I send this reply to Nora?", choices: ["Yes, send the reply to Nora", "Don't send it"], background: DRAFT };

/** One board and a stand-in AI whose replies wait while `hold` is on. */
async function start(seed?: (home: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "ck-contract-questions-"));
  const gate = join(dir, "gate"), calls = join(dir, "calls.json");
  writeFileSync(gate, "");
  writeFileSync(calls, JSON.stringify([{ method: "GET", path: "/api/profiles", waitFile: gate }]));
  const d: Daemon = await startRoomDaemon({
    fakeMode: "call",
    env: { CKANBAN_TICK_MS: "200", FAKE_ENV_KEYS: "CKANBAN_TEAM_TOKEN,CKANBAN_QUICK_CHAT", FAKE_CALLS_FILE: calls, FAKE_CALL_OUT: join(dir, "out.jsonl") },
    before(dirs) {
      mkdirSync(join(dirs.home, "profiles/one"), { recursive: true });
      writeFileSync(join(dirs.home, "profiles/one/profile.json"), JSON.stringify({ name: "ONE", slug: "one", path: dirs.project, baseBranch: "main", createdAt: "2026-09-01T08:00:00.000Z" }));
      mkdirSync(join(dirs.home, "chat-page"));
      writeFileSync(join(dirs.home, "chat-page/settings.json"), JSON.stringify({ on: true, home: "one" }));
      seed?.(dirs.home);
    },
  });
  const user = (method: string, path: string, body?: unknown) => asUser(d.url, method as "GET", path, body as object);
  const file = () => JSON.parse(readFileSync(join(d.home, `profiles/one/chats/home${defaultId}.json`), "utf8"));
  const prompts = () => readJsonl(d.env.FAKE_ARGS_FILE).filter((x: any) => !x.side && x.env?.CKANBAN_QUICK_CHAT) as any[];
  const p = {
    d, user, file, prompts,
    hold: () => existsSync(gate) && unlinkSync(gate),
    go: () => writeFileSync(gate, ""),
    list: async () => (await user("GET", all)).data.questions as any[],
    async send(text: string) {
      const r = await user("POST", `${chat}/messages`, { text, typed: true });
      expect(r.status, r.text).toBe(202);
    },
    turn: (n: number) => until(() => prompts()[n - 1], 15_000, `turn ${n}`),
    idle: (n: number) => until(async () => {
      const c = file();
      return (c.homeTurns ?? 0) >= n && !c.homePending && !c.homeQueue && !(await user("GET", chat)).data.chat.running ? c : null;
    }, 30_000, `${n} replies`),
    /** `use` with the tools of the reply to `text`, which is turn `n`. */
    async reply(n: number, text: string, use: (tool: (a: object) => Promise<{ text: string; isError?: boolean }>, turn: any) => Promise<void>) {
      p.hold();
      await p.send(text);
      const turn = await p.turn(n);
      const mcp = await startMcp(d, { env: turn.env });
      try {
        await use((a) => mcp.call("chat_questions", a as Record<string, unknown>) as never, turn);
      } finally {
        await mcp.close();
        p.go();
      }
      await p.idle(n);
    },
    said: async () => ((await user("GET", chat)).data.entries as any[]).filter((e) => e.kind === "user"),
  };
  return p;
}

test("a saved question waits without a ticket, survives /clear and a restart, and its answer goes in once with what it answers", async () => {
  const p = await start();
  try {
    let id = "";
    await p.reply(1, "Look through the mail", async (tool, turn) => {
      expect(turn.prompt).not.toContain("Your saved questions");
      const r = await tool({ action: "save", ...NORA });
      expect(r.text).toContain("It stands under Needs you");
      id = /q_\w+/.exec(r.text)![0];
      expect((await tool({ action: "save", ...NORA })).text).toContain(id);
      expect((await tool({ action: "list" })).text).toContain(JSON.stringify(DRAFT));
      expect((await tool({ action: "save", title: "Only a title" })).isError).toBe(true);
    });
    const [q] = await p.list();
    expect(q).toMatchObject({ id, bot: defaultId, rev: 1, ...NORA, snoozedUntil: null, reply: `${defaultId}-1-reply` });
    // No ticket, and it is the user's alone.
    expect((await p.d.api("GET", "/api/profiles/one/tickets")).data).toHaveLength(0);
    const run = p.prompts()[0].env;
    for (const headers of [undefined, { authorization: `Bearer ${run.CKANBAN_TEAM_TOKEN}` }]) {
      expect((await p.d.api("GET", all, undefined, headers)).status).toBe(403);
      expect((await p.d.api("POST", `${all}/${id}/answer`, { text: "Yes", rev: 1 }, headers)).status).toBe(403);
    }
    expect((await p.user("POST", `${chat}/questions`, NORA)).status).toBe(403);

    // Newer messages, a fresh start and a restart don't take it away.
    await p.reply(2, "What's the weather?", async (_, turn) => {
      expect(turn.prompt).toContain("Your saved questions");
      expect(turn.prompt).toContain(`- ${id} "Reply to Nora about the tarts"`);
      expect(turn.prompt).not.toContain("40 lemon tarts");
    });
    expect((await p.user("POST", `${chat}/fresh`, {})).data.done).toBe("now");
    p.d.kill();
    await p.d.exited();
    await p.d.respawn();
    expect(await p.list()).toMatchObject([{ id }]);
    const place = (await p.user("GET", `${all}/${id}/place`)).data;
    expect(place).toMatchObject({ bot: defaultId, uuid: `${defaultId}-1-reply` });
    const there = (await p.user("GET", `${chat}?before=${encodeURIComponent(place.before)}`)).data.entries.map((e: any) => e.uuid);
    expect(there).toContain(place.uuid);

    // While the teammate is busy: the answer waits its turn, and the question is gone at once. The same tap again, and another one.
    p.hold();
    await p.send("Something else");
    await p.turn(3);
    const body = { text: "Yes, send the reply to Nora", typed: false, rev: 1, requestId: crypto.randomUUID() };
    const [a, b] = await Promise.all([p.user("POST", `${all}/${id}/answer`, body), p.user("POST", `${all}/${id}/answer`, body)]);
    expect([a.status, b.status, a.data.questions, b.data.questions]).toEqual([200, 200, [], []]);
    expect((await p.user("POST", `${all}/${id}/answer`, { ...body, requestId: crypto.randomUUID() })).status).toBe(409);
    expect((await p.said()).at(-1)).toMatchObject({ text: body.text, queued: true, answered: NORA.title });
    p.go();
    await p.idle(4);
    const prompt = p.prompts()[3].prompt as string;
    expect(prompt.startsWith(body.text)).toBe(true);
    expect(prompt).toContain("What this message answers");
    expect(prompt).toContain(`"${NORA.title}" "${NORA.question}"`);
    expect(prompt).toContain(JSON.stringify(DRAFT));
    expect(prompt).not.toContain("Your saved questions\"");
    expect((await p.said()).filter((e) => e.text === body.text)).toMatchObject([{ answered: NORA.title }]);
    expect(p.prompts()[2].prompt).not.toContain("What this message answers");
    expect(readJsonl(join(p.d.home, `chat-page/one/${defaultId}/closed-questions.ndjson`))).toMatchObject([{ id, how: "answered" }]);
  } finally {
    await p.d.stop();
  }
}, MANY_USER_REQUESTS_MS);

test("a changed draft has to be seen first; put off, dismissed and taken back; the teammate closes one itself", async () => {
  const p = await start();
  try {
    let id = "";
    await p.reply(1, "Look through the mail", async (tool) => {
      id = /q_\w+/.exec((await tool({ action: "save", ...NORA })).text)![0];
    });
    await p.reply(2, "Make it 130 euro", async (tool) => {
      expect((await tool({ action: "save", id, background: DRAFT.replace("120", "130") })).text).toContain("Changed");
    });
    const old = await p.user("POST", `${all}/${id}/answer`, { text: "Yes, send the reply to Nora", typed: false, rev: 1 });
    expect([old.status, old.data.error]).toEqual([409, "This question has changed since. Look at it again, then answer. Your answer was not sent."]);
    // The answer under the old reply is about the old draft.
    expect((await p.user("POST", `${chat}/messages`, { text: "Yes, send the reply to Nora", typed: false, answers: `${defaultId}-1-reply` })).status).toBe(409);
    expect(await p.list()).toMatchObject([{ id, rev: 2, title: NORA.title, choices: NORA.choices, background: DRAFT.replace("120", "130"), reply: `${defaultId}-2-reply` }]);
    expect(p.file().homeTurns).toBe(2);

    const press = async (what: string, body: object = {}) => (await p.user("POST", `${all}/${id}/${what}`, body)).data.questions;
    const week = Date.now() + 168 * 3_600_000;
    const off = (await press("snooze", { hours: 168 }))[0].snoozedUntil;
    expect(Math.abs(Date.parse(off) - week)).toBeLessThan(60_000);
    expect((await p.user("POST", `${all}/${id}/snooze`, { hours: 0 })).status).toBe(400);
    expect((await press("unsnooze"))[0].snoozedUntil).toBeNull();
    expect(await press("dismiss")).toEqual([]);
    expect(await press("reopen")).toMatchObject([{ id, rev: 2 }]);
    expect(await press("dismiss")).toEqual([]);

    // Three more messages: only the fifth brings the reminder, which names what was closed.
    for (const n of [3, 4]) await p.reply(n, `Message ${n}`, async (_, turn) => expect(turn.prompt).not.toContain("Is a question missing?"));
    let ribbon = "";
    await p.reply(5, "Message 5", async (tool, turn) => {
      expect(turn.prompt).toContain("Is a question missing?");
      expect(turn.prompt).toContain(`- "${NORA.title}": "${NORA.question}" (dismissed by the user`);
      expect((await tool({ action: "save", id, question: "Again?" })).text).toContain("dismissed by the user");
      ribbon = /q_\w+/.exec((await tool({ action: "save", title: "Ribbon colour", question: "Which ribbon?", choices: ["Green", "Cream"] })).text)![0];
    });
    // Tapped under the reply itself: that settles it too.
    expect((await p.user("POST", `${chat}/messages`, { text: "Green", typed: false, answers: `${defaultId}-5-reply` })).status).toBe(202);
    expect(await p.list()).toEqual([]);
    await p.idle(6);
    expect(p.prompts()[5].prompt).toContain("What this message answers");
    await p.reply(7, "And the bags?", async (tool) => {
      const bags = /q_\w+/.exec((await tool({ action: "save", title: "Bags", question: "Paper or cloth?" })).text)![0];
      expect(bags).not.toBe(ribbon);
      expect((await tool({ action: "close", id: bags, note: "Said here: paper" })).text).toContain("Closed");
    });
    expect(await p.list()).toEqual([]);
  } finally {
    await p.d.stop();
  }
}, MANY_USER_REQUESTS_MS);

test("a yes to a saved question never goes on to a ticket, and a tap is only taken for the one question it fits", async () => {
  const p = await start();
  try {
    const t = (await p.d.api("POST", "/api/profiles/one/tickets", { title: "Cake menu", body: "Make it" })).data;
    await p.reply(1, "Look through the mail", async (tool) => {
      // Two with the same choice in one reply: nobody knows which one a tap means.
      for (const title of ["Reply to Nora", "Reply to the mill"]) await tool({ action: "save", title, question: "Send it?", choices: ["Yes, send it"], background: DRAFT });
    });
    expect((await p.user("POST", `${chat}/messages`, { text: "Yes, send it", typed: false, answers: `${defaultId}-1-reply` })).status).toBe(202);
    await p.idle(2);
    expect([(await p.list()).length, p.prompts()[1].prompt.includes("What this message answers")]).toEqual([2, false]);

    p.hold();
    const [q] = await p.list();
    expect((await p.user("POST", `${all}/${q.id}/answer`, { text: "Yes, send it", typed: false, rev: 1 })).status).toBe(200);
    const mcp = await startMcp(p.d, { env: (await p.turn(3)).env });
    try {
      const r = await mcp.call("answer_ticket", { id: t.id, profile: "one" });
      expect([r.isError, r.text]).toEqual([true, expect.stringContaining("this message answers a question you saved, not that ticket")]);
    } finally {
      await mcp.close();
      p.go();
    }
    await p.idle(3);
  } finally {
    await p.d.stop();
  }
}, MANY_USER_REQUESTS_MS);

test("an answer the board was stopped in the middle of is settled by the chat; nobody's question counts", async () => {
  const at = "2026-12-20T08:00:00.000Z";
  const open = (id: string, more: object) => ({ id, home: "one", bot: defaultId, at, rev: 1, row: 1, ...NORA, title: id, ...more });
  const p = await start((home) => {
    writeFileSync(join(home, "chat-page/questions.json"), JSON.stringify({ open: [
      open("q_in", { sending: 1, request: "req-1" }), open("q_not", { sending: 1 }), open("q_gone", { bot: "nobody" }), open("q_moved", { home: "two" }),
    ], closed: [] }));
    const chats = join(home, "profiles/one/chats");
    mkdirSync(join(chats, `home${defaultId}.turns`), { recursive: true });
    writeFileSync(join(chats, `home${defaultId}.turns/1.json`), JSON.stringify({ at, user: "Yes", assistant: "Sent.", provider: "claude", sourceMs: Date.parse(at) - 9000, answered: { id: "q_in", title: "q_in", question: "Send?" } }));
    writeFileSync(join(chats, `home${defaultId}.json`), JSON.stringify({ id: `home${defaultId}`, botId: defaultId, ai: "claude", provider: "claude", title: "Home", titleState: "home", createdAt: at, updatedAt: at, firstMessage: "Yes", started: false, homeTurns: 1 }));
  });
  try {
    expect((await p.list()).map((q) => q.id)).toEqual(["q_not"]);
    const r = await p.user("POST", `${all}/q_gone/answer`, { text: "Yes", typed: true, rev: 1 });
    expect([r.status, r.data.error]).toEqual([409, "The teammate who asked isn't there any more. Your answer was not sent."]);
    // The page sends it again after the stop: it went in, and is told so.
    const again = await p.user("POST", `${all}/q_in/answer`, { text: "Yes", typed: true, rev: 1, requestId: "req-1" });
    expect([again.status, again.data.questions.length, p.file().homeTurns]).toEqual([200, 1, 1]);
    // Switched off, nothing is listed or taken; on again it is there.
    await p.user("PATCH", "/api/chat-page", { on: false });
    expect([(await p.user("GET", all)).status, (await p.user("POST", `${all}/q_not/dismiss`, {})).status]).toEqual([409, 409]);
    await p.user("PATCH", "/api/chat-page", { on: true });
    expect(await p.list()).toHaveLength(1);
  } finally {
    await p.d.stop();
  }
}, MANY_USER_REQUESTS_MS);
