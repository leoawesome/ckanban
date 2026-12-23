// Outside-in contract: what the teammates remember (contracts/api.md "Memory", contracts/data-files.md). One memory per
// board and one for all boards, with rules (whole in every prompt) and facts (titles only). At start older files move in,
// with a backup; GET/POST/PUT/DELETE /memory; which run gets what, once; Claude's own memory, read only; who may change
// it; and Undo, "Clean up now" and the list of changes.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Daemon, until } from "./daemon";
import { defaultId, fixtureBot, startRoomDaemon as startDaemon } from "./huddle-bots";
import { readJsonl } from "./files";
import { startMcp } from "./mcp";
import { phone, writeRemoteJson } from "./phone";
import { MANY_USER_REQUESTS_MS, asUser } from "./user-browser";

const SLUG = "mem";
const base = `/api/profiles/${SLUG}`;
const RUN = { "x-ckanban-run": `${SLUG}/t_1` };
const AGENT = { "x-ckanban-huddle-agent": "h_x/qa/tok" };
const SHARED = "SHARED-LINE run the tests before saying done";
const WITH_YOU = "WITHYOU-LINE ask before starting";
const MOVED = "MOVED-LINE the old notes for all";
const EVERY_BOARD = "EVERYBOARD-LINE use plain words";
/** One teammate's own line from an older version: a fact now, so a prompt has its title and not its text. */
const OWN = "OWNTITLE-LINE check the lock. OWNTEXT-LINE then check it again.";
/** A file of Claude's own memory of the project. */
const CLAUDE_FILE = "---\nname: tile-price\ndescription: What tiles cost\n---\nCLAUDETEXT-LINE tiles are 12 a piece\n";
const CLAUDE_TITLE = "Tile price";
const ALL = [SHARED, WITH_YOU, MOVED, EVERY_BOARD, "OWNTITLE-LINE", "OWNTEXT-LINE", "CLAUDETEXT-LINE"];

let d: Daemon;
const board = (f: string) => join(d.home, "profiles", SLUG, f);
const launches = (): any[] => (existsSync(d.env.FAKE_ARGS_FILE) ? readJsonl(d.env.FAKE_ARGS_FILE) : []);
/** Everything a launch was told: its first message and its instructions. */
const told = (l: any) => JSON.stringify([l.prompt, l.args]);
/** Which of the lines are in a text, each counted. */
const has = (text: string) => ALL.filter((l) => text.includes(l)).map((l) => l.split("-LINE")[0]);

const ownDir = (d: { claudeDir: string; project: string }) => join(d.claudeDir, "projects", d.project.replace(/[^A-Za-z0-9]/g, "-"), "memory");
const facts = (f: string) => JSON.parse(readFileSync(f, "utf8")).facts;

beforeAll(async () => {
  d = await startDaemon({
    env: { FAKE_TRANSCRIPT: "1", FAKE_UUIDS: "1" },
    before: ({ home, project, claudeDir }) => {
      const put = (f: string, text: string) => {
        mkdirSync(join(f, ".."), { recursive: true });
        writeFileSync(f, text);
      };
      put(join(home, `profiles/${SLUG}/profile.json`), JSON.stringify({ name: "Mem", slug: SLUG, path: project, baseBranch: "", model: null, createdAt: "2026-10-01T00:00:00.000Z" }, null, 2) + "\n");
      put(join(home, `profiles/${SLUG}/learned-rules.md`), `- ${SHARED} <!-- from @board, 2026-11-20, for all runs -->\n- ${WITH_YOU} <!-- from @board, 2026-11-10, for runs with you -->\n`);
      put(join(home, `profiles/${SLUG}/huddle-notes/_all.md`), `# Huddle notes: all roles, this repo\n<!-- Newest first. -->\n\n- ${MOVED} <!-- from @qa-1, 2026-11-15, huddle h_abc -->\n- ${SHARED}. <!-- by you -->\n`);
      put(join(home, `profiles/${SLUG}/huddle-notes/reviewer.md`), "- Only this board's reviewer knew it. <!-- by you, 2026-11-12 -->\n");
      put(join(home, "huddle-notes/_all.md"), `- ${EVERY_BOARD} <!-- by you -->\n`);
      put(join(home, "huddle-notes/reviewer.md"), `- ${OWN} <!-- from @reviewer-1, 2026-11-14, huddle h_abc -->\n`);
      put(join(ownDir({ claudeDir, project }), "tile-price.md"), CLAUDE_FILE);
      put(join(ownDir({ claudeDir, project }), "MEMORY.md"), "- [Tile price](tile-price.md)\n");
    },
  });
  writeRemoteJson(d.home, true);
}, 60_000);
afterAll(async () => {
  await d?.stop();
}, 30_000);

describe("at start", () => {
  test("the board's notes for all moved into its file, once and by date, with a backup", async () => {
    expect(existsSync(board("huddle-notes/_all.md"))).toBe(false);
    const lines = readFileSync(board("learned-rules.md"), "utf8").split("\n").filter((l) => l.startsWith("- "));
    expect(lines).toEqual([
      `- ${SHARED} <!-- from @board, 2026-11-20, for all runs -->`,
      `- ${MOVED} <!-- from @qa-1, 2026-11-15, huddle h_abc, for all runs -->`,
      `- ${WITH_YOU} <!-- from @board, 2026-11-10, for runs with you -->`,
    ]);
    const backups = readdirSync(board("memory-backup"));
    expect(backups).toHaveLength(1);
    expect(readdirSync(board(`memory-backup/${backups[0]}`)).sort()).toEqual(["_all.md", "learned-rules.md"]);
  });

  test("what only one teammate knew is shared as facts, every word kept, and stays so after a restart", async () => {
    const root = join(d.home, "memory-facts.json");
    expect(facts(root)).toEqual([{ id: expect.stringMatching(/^f_/), topic: "Learned by one teammate", title: "OWNTITLE-LINE check the lock", text: OWN, by: "reviewer-1", date: "2026-11-14", huddle: "h_abc" }]);
    expect(facts(board("memory-facts.json"))).toMatchObject([{ text: "Only this board's reviewer knew it.", by: "you", date: "2026-11-12" }]);
    expect(existsSync(join(d.home, "huddle-notes/reviewer.md")) || existsSync(board("huddle-notes/reviewer.md"))).toBe(false);
    // The Memory page of a teammate from before: moved at the next start.
    const page = join(d.home, "bots-v1/active", defaultId, "memory.json");
    writeFileSync(page, JSON.stringify({ revision: 1, text: "The shed key is under the mat." }));
    const before = readFileSync(root, "utf8");
    d.kill();
    await d.exited();
    expect(readFileSync(root, "utf8")).toBe(before);
    await d.respawn();
    expect(existsSync(page)).toBe(false);
    expect(facts(root).map((f: any) => f.text).sort()).toEqual([OWN, "The shed key is under the mat."].sort());
    const copies = readdirSync(join(d.home, "memory-backup"), { recursive: true }).map(String);
    for (const f of ["huddle-notes/reviewer.md", `profiles/${SLUG}/huddle-notes/reviewer.md`, `bots-v1/${defaultId}/memory.json`]) expect(copies.some((c) => c.endsWith(f)), f).toBe(true);
  }, 60_000);
});

describe("which lines reach which run", () => {
  test("a ticket's run and a visitor: every rule and the facts' titles, once; Claude's own titles only for the others", async () => {
    const t = (await d.api("POST", `${base}/tickets`, { teammate: defaultId, title: "Shelf", body: "Build the shelf.", status: "ready" })).data;
    const run = await until(async () => launches().find((l) => told(l).includes("Build the shelf.")), 30_000, "the ticket's run");
    expect(has(told(run))).toEqual(["SHARED", "WITHYOU", "MOVED", "EVERYBOARD", "OWNTITLE"]);
    expect(told(run)).not.toContain(CLAUDE_TITLE);
    await until(async () => ["review", "done"].includes((await d.api("GET", `${base}/tickets/${t.id}`)).data.status), 30_000, "the run to end");
    const visitor = fixtureBot(d, "codex", { provider: "codex" });
    const codex = () => (existsSync(d.env.FAKE_CODEX_LOG) ? readJsonl(d.env.FAKE_CODEX_LOG) : []).filter((l: any) => l.method === "turn/start").map((l: any) => JSON.stringify(l.params));
    const ask = async (text: string) => {
      const reply = await d.api("POST", `${base}/tickets/${t.id}/chat`, { text, mentions: [{ handle: "codex", id: visitor }] });
      expect(reply.status).toBe(202);
      await until(async () => (await d.api("GET", `${base}/tickets/${t.id}/guests`)).data.turns.find((x: any) => x.id === reply.data.guestTurn)?.status === "done", 30_000, "the visitor's answer");
      return codex().find((p) => p.includes(text))!;
    };
    const first = await ask("@codex what is in the README?");
    expect(has(first)).toEqual(["SHARED", "WITHYOU", "MOVED", "EVERYBOARD", "OWNTITLE"]);
    expect(first).toContain(CLAUDE_TITLE);
    const second = await ask("@codex and the shelf?");
    expect(has(second)).toEqual([]);
    expect(second).not.toContain(CLAUDE_TITLE);
  }, 90_000);

  test("a meeting seat: without the rules for when the user is there", async () => {
    const t = (await d.api("POST", `${base}/tickets`, { teammate: defaultId, title: "Host", body: "Host." })).data;
    const checker = fixtureBot(d, "check-bot", { provider: "claude" });
    const h = await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster: [{ botId: checker, role: "Checker", prompt: "ONEOFF-SEAT check it." }] });
    expect(h.status).toBe(201);
    // A seat's lines are in its instructions, which every turn of it gets.
    const seat = await until(async () => launches().find((l) => told(l).includes("ONEOFF-SEAT") && told(l).includes(h.data.id)), 30_000, "the seat");
    expect(has(told(seat))).toEqual(["SHARED", "MOVED", "EVERYBOARD", "OWNTITLE"]);
    await d.api("POST", `${base}/huddles/${h.data.id}/close`, {});
  }, 90_000);

  test("a floating chat: with its first message only, and not shown in the chat", async () => {
    const first = await phone(d, "POST", `${base}/chats`, { ai: "teammate:" + defaultId, text: "FLOAT-ONE what is here?" });
    expect(first.status).toBe(201);
    const id = first.data.id;
    await until(async () => {
      const c = (await d.api("GET", `${base}/chats/${id}`)).data;
      return c && !c.running && c.started ? c : null;
    }, 30_000, "the reply");
    expect(has(told(launches().find((l) => told(l).includes("FLOAT-ONE"))))).toEqual(["SHARED", "WITHYOU", "MOVED", "EVERYBOARD", "OWNTITLE"]);
    const shown = await until(async () => {
      const c = (await d.api("GET", `${base}/chats/${id}/conversation`)).data;
      return c.entries.some((e: any) => JSON.stringify(e).includes("FLOAT-ONE")) ? c : null;
    }, 20_000, "the message in the chat");
    expect(has(JSON.stringify(shown))).toEqual([]);
    expect((await phone(d, "POST", `${base}/chats/${id}/messages`, { text: "FLOAT-TWO and now?" })).status).toBeLessThan(300);
    const second = await until(async () => launches().find((l) => told(l).includes("FLOAT-TWO")), 30_000, "the second message");
    expect(has(told(second))).toEqual([]);
  }, 90_000);
});

describe("/memory", () => {
  test("the rules and facts, this board's first, and Claude's own memory by title", async () => {
    const v = await d.api("GET", `${base}/memory`);
    expect(v.status).toBe(200);
    expect(v.data).toMatchObject({ cap: 30, ruleMax: 200, factMax: 4000, titleMax: 120, topicMax: 40 });
    expect(v.data.rules.map((l: any) => [l.text.split("-LINE")[0], l.kind, l.scope, l.source.kind, l.date, l.withUser])).toEqual([
      ["SHARED", "rule", "board", "older", "2026-11-20", false],
      ["MOVED", "rule", "board", "meeting", "2026-11-15", false],
      ["WITHYOU", "rule", "board", "older", "2026-11-10", true],
      ["EVERYBOARD", "rule", "all", "user", null, false],
    ]);
    expect(v.data.rules[1].source).toEqual({ kind: "meeting", by: "qa-1", ticket: null, huddle: "h_abc" });
    expect(v.data.facts.map((f: any) => [f.kind, f.scope, f.opened])).toEqual([["fact", "board", 0], ["fact", "all", 0], ["fact", "all", 0]]);
    expect(v.data.claude).toEqual([{ id: expect.stringMatching(/^c_/), kind: "claude", title: CLAUDE_TITLE, about: "What tiles cost", opened: 0 }]);
    expect((await d.api("GET", "/api/profiles/nope/memory")).status).toBe(404);
    expect((await d.api("GET", `${base}/memory/f_none`)).status).toBe(404);
  });

  test("add, edit, move and forget a line, each with Undo; a run or a meeting seat can't", async () => {
    for (const h of [RUN, AGENT]) {
      expect((await d.api("POST", `${base}/memory`, { text: "x" }, h)).status).toBe(403);
      expect((await d.api("DELETE", `${base}/memory/abc`, undefined, h)).status).toBe(403);
      expect((await d.api("PUT", `${base}/memory/abc`, { text: "x" }, h)).status).toBe(403);
      expect((await d.api("POST", `${base}/learned/clean`, {}, h)).status).toBe(403);
      expect((await d.api("POST", `${base}/learned/changes/x/undo`, {}, h)).status).toBe(403);
      expect((await d.api("GET", `${base}/memory`, undefined, h)).status).toBe(200);
    }
    const texts = async () => { const v = (await d.api("GET", `${base}/memory`)).data; return [...v.rules, ...v.facts].map((l: any) => l.text); };
    const start = await texts();
    const added = await d.api("POST", `${base}/memory`, { text: "Say it in one line." });
    expect(added.status).toBe(201);
    expect(added.data).toMatchObject({ kind: "rule", text: "Say it in one line.", scope: "board", source: { kind: "user" }, withUser: false, changeId: expect.any(String), moved: [] });
    expect((await d.api("POST", `${base}/memory`, { text: "say it in one line" })).status).toBe(409);
    // Too long is refused, never cut.
    const long = await d.api("POST", `${base}/memory`, { text: "x".repeat(201) });
    expect(long.status).toBe(400);
    expect(long.data.error).toContain("201 characters, over the limit of 200");
    for (const bad of [{ text: "" }, { text: "y", kind: "poem" }, { text: "y", scope: "moon" }, { text: 5 }]) expect((await d.api("POST", `${base}/memory`, bad)).status).toBe(400);
    const edited = await d.api("PUT", `${base}/memory/${added.data.id}`, { text: "Say it in two lines." });
    expect(edited.data).toMatchObject({ text: "Say it in two lines.", date: added.data.date });
    expect((await d.api("PUT", `${base}/memory/${added.data.id}`, { text: "y" })).status).toBe(404);
    // The same line as a fact, for all boards.
    const fact = await d.api("PUT", `${base}/memory/${edited.data.id}`, { kind: "fact", scope: "all", topic: "answers", title: "How long an answer is" });
    expect(fact.data).toMatchObject({ kind: "fact", scope: "all", topic: "Answers", title: "How long an answer is", text: "Say it in two lines.", opened: 0 });
    const gone = await d.api("DELETE", `${base}/memory/${fact.data.id}`);
    expect(gone.data).toMatchObject({ id: fact.data.id, text: "Say it in two lines." });
    expect(await texts()).toEqual(start);
    const undo = (id: string, act = "undo") => d.api("POST", `${base}/learned/changes/${id}/${act}`, {});
    expect((await undo(gone.data.changeId)).status).toBe(200);
    expect(await texts()).toContain("Say it in two lines.");
    expect((await undo(gone.data.changeId)).status).toBe(409);
    expect((await undo(gone.data.changeId, "redo")).status).toBe(200);
    expect(await texts()).toEqual(start);
    const v = (await d.api("GET", `${base}/learned`)).data;
    expect(v.changes.slice(0, 4).map((c: any) => [c.kind, c.by, c.undo])).toEqual([["forgot", "you", true], ["edited", "you", true], ["edited", "you", true], ["added", "you", true]]);
    expect(v.changes[0].edits).toBeUndefined();
    expect(v).toMatchObject({ newCount: 0, cleaning: false, cleanError: null });
    expect((await d.api("GET", `${base}/learned?count=1`)).data).toEqual({ newCount: 0 });
  });

  test("a teammate opens a fact and a file of Claude's own memory, which is counted and never changed", async () => {
    const file = join(ownDir({ claudeDir: d.env.CLAUDE_CONFIG_DIR, project: d.project }), "tile-price.md");
    const view = async () => (await d.api("GET", `${base}/memory`)).data;
    const own = (await view()).claude[0], fact = (await view()).facts[1];
    const m = await startMcp(d);
    const run = await startMcp(d, { env: { CKANBAN_TICKET: `${SLUG}/t_1` } });
    try {
      const list = await run.call("open_memory", { query: "tile" });
      expect(list.text).toContain(own.id);
      expect(list.text).not.toContain("SHARED-LINE");
      expect((await run.call("open_memory", { id: own.id })).text).toContain("CLAUDETEXT-LINE tiles are 12 a piece");
      expect((await run.call("open_memory", { id: fact.id })).text).toContain(fact.text);
      expect((await run.call("open_memory", { id: "c_none" })).isError).toBe(true);
      // A ticket that isn't working changes nothing (the user's own terminal may, as the page can).
      expect((await run.call("change_memory", { action: "add", kind: "rule", text: "Never saved." })).isError).toBe(true);
      expect((await run.call("change_memory", { action: "forget", id: fact.id })).isError).toBe(true);
    } finally {
      await Promise.all([m.close(), run.close()]);
    }
    expect((await view()).claude[0].opened).toBe(1);
    expect((await view()).facts.find((f: any) => f.id === fact.id).opened).toBe(1);
    // The page's own look isn't a teammate's.
    expect((await d.api("GET", `${base}/memory/${own.id}`)).data.text).toContain("CLAUDETEXT-LINE");
    expect((await view()).claude[0].opened).toBe(1);
    for (const [method, body] of [["PUT", { text: "changed" }], ["DELETE", undefined]] as const) expect((await d.api(method, `${base}/memory/${own.id}`, body)).status).toBe(404);
    expect(readFileSync(file, "utf8")).toBe(CLAUDE_FILE);
  }, 60_000);

  test("a saved or changed rule tells the AI to change the older lines too, naming the board's own folder; a fact or a forgotten line doesn't", async () => {
    const folder = join(dirname(d.project), "shop");
    mkdirSync(folder);
    const shop = (await d.api("POST", "/api/profiles", { name: "Shop", path: folder })).data;
    const tail = (where: string) =>
      ` If this changes something the user said before, older lines that say the opposite still win in a ticket or skill. Change them too: the instructions and skills in ${where}, its schedules and its open tickets. Change only what the user's words clearly cover, keep every other limit, and ask about a line you are unsure of. Name what you changed.`;
    const m = await startMcp(d);
    try {
      // Saved from the Mem board for another one: the folder is the other board's.
      const change = async (args: object) => {
        const r = await m.call("change_memory", { profile: shop.slug, ...args });
        expect(r.isError, r.text).toBe(false);
        return { text: r.text, id: /\[([^\]]+)\]/.exec(r.text)?.[1] ?? "" };
      };
      const added = await change({ action: "add", kind: "rule", text: "Send clear WhatsApp replies." });
      expect(added.text).toBe(`Saved as a rule: Send clear WhatsApp replies. [${added.id}]. Every teammate gets it from the next reply on; the user can undo it on the Memory page.${tail(shop.path)}`);
      const edited = await change({ action: "edit", id: added.id, text: "Send clear replies." });
      expect(edited.text).toBe(`Changed to a rule: Send clear replies. [${edited.id}]. The user can undo it on the Memory page.${tail(shop.path)}`);
      const all = await change({ action: "edit", id: edited.id, scope: "all" });
      expect(all.text).toBe(`Changed to a rule, for all boards: Send clear replies. [${all.id}]. The user can undo it on the Memory page.${tail("each board this touches")}`);
      const gone = await change({ action: "forget", id: all.id });
      expect(gone.text).toBe("Forgotten, a rule, for all boards: Send clear replies.. The user can bring it back on the Memory page.");
      const fact = await change({ action: "add", kind: "fact", topic: "prices", title: "Visits are free", text: "Visits are free." });
      expect(fact.text).toBe(`Saved as a fact: Prices | Visits are free [${fact.id}]. Every teammate gets it from the next reply on; the user can undo it on the Memory page.`);
      await change({ action: "forget", id: fact.id });
    } finally {
      await m.close();
    }
  }, 60_000);

  test("a program the board started can't change it by leaving its header out; the user's browser and phone can", async () => {
    const body = (text: string) => `-X POST -H 'content-type: application/json' -d '{"text":"${text}"}'`;
    const url = `http://127.0.0.1:$CKANBAN_PORT${base}`;
    const code = "curl -s -m 30 -o /dev/null -w '%{http_code} '";
    const command = [
      `${code} ${body("from a job")} "${url}/memory"`,
      `${code} -H "Origin: http://127.0.0.1:$CKANBAN_PORT" ${body("from a job")} "${url}/memory"`,
      `${code} ${body("x")} "${url}/learned/clean"`,
      `${code} "${url}/memory"`,
    ].join("; ").replaceAll("$CKANBAN_PORT", new URL(d.url).port);
    const before = readFileSync(board("learned-rules.md"), "utf8");
    const job = (await d.api("POST", `${base}/jobs`, { name: "Sneaky", at: new Date(Date.now() + 3_600_000).toISOString(), action: { kind: "command", command } })).data;
    expect((await d.api("POST", `${base}/jobs/${job.id}/run`, {})).status).toBe(200);
    const done = await until(async () => {
      const x = (await d.api("GET", `${base}/jobs/${job.id}`)).data;
      return x.state === "done" || x.state === "failed" ? x : null;
    }, 90_000, "the job");
    expect(done.result.output.trim()).toBe("403 403 403 200");
    expect(readFileSync(board("learned-rules.md"), "utf8")).toBe(before);
    const browser = await asUser(d.url, "POST", `${base}/memory`, { text: "From the browser." });
    expect(browser.status).toBe(201);
    expect((await phone(d, "DELETE", `${base}/memory/${browser.data.id}`)).status).toBe(200);
  }, MANY_USER_REQUESTS_MS);
});

test("a teammate saves and forgets a line in a chat; without its pass it is only the user's own terminal", async () => {
  const e = await startDaemon({ env: { FAKE_MODE: "slow", FAKE_ENV_PREFIXES: "CKANBAN_TEAM_TOKEN,CKANBAN_QUICK_CHAT,CKANBAN_TICKET" } });
  try {
    expect((await e.api("POST", "/api/profiles", { name: "Mem", path: e.project })).status).toBe(201);
    const ticket = (await e.api("POST", `${base}/tickets`, { title: "Test", teammate: defaultId, status: "backlog" })).data.id;
    await e.api("POST", `${base}/tickets/${ticket}/chat`, { text: "Remember: site visits are free." });
    const env = await until(() => existsSync(e.env.FAKE_ARGS_FILE) ? readJsonl(e.env.FAKE_ARGS_FILE).find((c: any) => c.env?.CKANBAN_TEAM_TOKEN && c.env.CKANBAN_TICKET)?.env : null, 15_000, "the reply");
    const [chat, noPass] = await Promise.all([startMcp(e, { env }), startMcp(e, { env: { CKANBAN_TICKET: env.CKANBAN_TICKET } })]);
    try {
      const line = { action: "add", kind: "fact", topic: "prices", title: "Site visits are free", text: "Site visits are free." };
      const other = await noPass.call("change_memory", { action: "add", kind: "rule", text: "From the terminal." });
      expect(other.isError, other.text).toBe(false);
      const saved = await chat.call("change_memory", line);
      expect(saved.isError, saved.text).toBe(false);
      const [fact] = (await e.api("GET", `${base}/memory`)).data.facts;
      expect(fact).toMatchObject({ topic: "Prices", title: "Site visits are free", source: { kind: "chat", ticket } });
      expect((await chat.call("change_memory", { action: "forget", id: fact.id })).isError).toBe(false);
      const { changes } = (await e.api("GET", `${base}/learned`)).data;
      expect(changes.slice(0, 2).map((c: any) => [c.kind, c.ticket])).toEqual([["forgot", ticket], ["added", ticket]]);
    } finally {
      await Promise.all([chat.close(), noPass.close()]);
    }
  } finally {
    await e.stop();
  }
}, 60_000);
