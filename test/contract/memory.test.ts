// Outside-in contract: what the teammates remember (contracts/api.md "Memory", contracts/data-files.md). The board's old
// `huddle-notes/_all.md` moves into `learned-rules.md` at start; GET/POST/PUT/DELETE /memory; and which lines reach which
// run: a ticket's run, a visitor in its chat, a meeting seat and a floating chat, each once and only its own.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { defaultId, fixtureBot, startRoomDaemon as startDaemon } from "./huddle-bots";
import { readJsonl } from "./files";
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
const OWN = { claude: "CLAUDE-LINE only claude", codex: "CODEX-LINE only codex", reviewer: "REVIEWER-LINE only the reviewer" };
const ALL = [SHARED, WITH_YOU, MOVED, EVERY_BOARD, ...Object.values(OWN)];

let d: Daemon;
const board = (f: string) => join(d.home, "profiles", SLUG, f);
const launches = (): any[] => (existsSync(d.env.FAKE_ARGS_FILE) ? readJsonl(d.env.FAKE_ARGS_FILE) : []);
/** Everything a launch was told: its first message and its instructions. */
const told = (l: any) => JSON.stringify([l.prompt, l.args]);
/** Which of the lines are in a text, each counted. */
const has = (text: string) => ALL.filter((l) => text.includes(l)).map((l) => l.split("-LINE")[0]);

beforeAll(async () => {
  d = await startDaemon({
    env: { FAKE_TRANSCRIPT: "1", FAKE_UUIDS: "1" },
    before: ({ home, project }) => {
      const put = (f: string, text: string) => {
        mkdirSync(join(home, f, ".."), { recursive: true });
        writeFileSync(join(home, f), text);
      };
      put(`profiles/${SLUG}/profile.json`, JSON.stringify({ name: "Mem", slug: SLUG, path: project, baseBranch: "", model: null, createdAt: "2026-10-01T00:00:00.000Z" }, null, 2) + "\n");
      put(`profiles/${SLUG}/learned-rules.md`, `- ${SHARED} <!-- from @board, 2026-11-20, for all runs -->\n- ${WITH_YOU} <!-- from @board, 2026-11-10, for runs with you -->\n`);
      put(`profiles/${SLUG}/huddle-notes/_all.md`, `# Huddle notes: all roles, this repo\n<!-- Newest first. -->\n\n- ${MOVED} <!-- from @qa-1, 2026-11-15, huddle h_abc -->\n- ${SHARED}. <!-- by you -->\n`);
      put("huddle-notes/_all.md", `- ${EVERY_BOARD} <!-- by you -->\n`);
      for (const [name, line] of Object.entries(OWN)) put(`huddle-notes/${name}.md`, `- ${line} <!-- by you -->\n`);
    },
  });
  // Keep the old named notes for the /memory API tests below. Runs read each saved teammate's own file.
  const visitor = fixtureBot(d, "codex", { provider: "codex" });
  for (const [id, text] of [[defaultId, OWN.claude], [visitor, OWN.codex]] as const) {
    writeFileSync(join(d.home, "bots-v1/active", id, "memory.json"), JSON.stringify({ revision: 1, text }));
  }
  writeRemoteJson(d.home, true);
}, 60_000);
afterAll(async () => {
  await d?.stop();
}, 30_000);

test("at start the board's notes for all moved into its file, once and by date, with a backup", async () => {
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

describe("which lines reach which run", () => {
  test("a ticket's run: what every teammate knows and what its AI learned; a visitor in its chat: the visitor's own, once", async () => {
    const t = (await d.api("POST", `${base}/tickets`, { teammate: defaultId, title: "Shelf", body: "Build the shelf.", status: "ready" })).data;
    const run = await until(async () => launches().find((l) => told(l).includes("Build the shelf.")), 30_000, "the ticket's run");
    expect(has(told(run))).toEqual(["SHARED", "WITHYOU", "MOVED", "EVERYBOARD", "CLAUDE"]);
    await until(async () => ["review", "done"].includes((await d.api("GET", `${base}/tickets/${t.id}`)).data.status), 30_000, "the run to end");
    const codex = () => (existsSync(d.env.FAKE_CODEX_LOG) ? readJsonl(d.env.FAKE_CODEX_LOG) : []).filter((l: any) => l.method === "turn/start").map((l: any) => JSON.stringify(l.params));
    const ask = async (text: string) => {
      const reply = await d.api("POST", `${base}/tickets/${t.id}/chat`, {
        text, mentions: [{ handle: "codex", id: fixtureBot(d, "codex") }],
      });
      expect(reply.status).toBe(202);
      const v = reply.data;
      await until(async () => (await d.api("GET", `${base}/tickets/${t.id}/guests`)).data.turns.find((x: any) => x.id === v.guestTurn)?.status === "done", 30_000, "the visitor's answer");
      return codex().find((p) => p.includes(text))!;
    };
    expect(has(await ask("@codex what is in the README?"))).toEqual(["SHARED", "WITHYOU", "MOVED", "EVERYBOARD", "CODEX"]);
    expect(has(await ask("@codex and the shelf?"))).toEqual([]);
  }, 90_000);

  test("a meeting seat: its teammate's own, without the lines for when the user is there", async () => {
    const t = (await d.api("POST", `${base}/tickets`, { teammate: defaultId, title: "Host", body: "Host." })).data;
    const reviewer = fixtureBot(d, "review-bot", {provider:"claude"});
    const checker = fixtureBot(d, "check-bot", {provider:"claude"});
    writeFileSync(join(d.home, "bots-v1/active", reviewer, "memory.json"), JSON.stringify({revision:1,text:OWN.reviewer}));
    const h = await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster: [
      { botId: reviewer, roleId: "reviewer" },
      { botId: checker, role: "Checker", prompt: "ONEOFF-SEAT check it." }
    ] });
    expect(h.status).toBe(201);
    // A seat's lines are in its instructions, which every turn of it gets.
    const seat = (word: string) => until(async () => launches().find((l) => told(l).includes(word) && told(l).includes(h.data.id)), 30_000, `the seat ${word}`);
    expect(has(told(await seat("REVIEWER-LINE")))).toEqual(["SHARED", "MOVED", "EVERYBOARD", "REVIEWER"]);
    expect(has(told(await seat("ONEOFF-SEAT")))).toEqual(["SHARED", "MOVED", "EVERYBOARD"]);
    await d.api("POST", `${base}/huddles/${h.data.id}/close`, {});
  }, 90_000);

  test("a floating chat: with its first message only, and not shown in the chat", async () => {
    const first = await phone(d, "POST", `${base}/chats`, { ai: "teammate:" + defaultId, text: "FLOAT-ONE what is here?" });
    expect(first.status).toBe(201);
    const id = first.data.id;
    const idle = () => until(async () => {
      const c = (await d.api("GET", `${base}/chats/${id}`)).data;
      return c && !c.running && c.started ? c : null;
    }, 30_000, "the reply");
    await idle();
    expect(has(told(launches().find((l) => told(l).includes("FLOAT-ONE"))))).toEqual(["SHARED", "WITHYOU", "MOVED", "EVERYBOARD", "CLAUDE"]);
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
  test("the shared lines and how many each teammate learned; one teammate's lines", async () => {
    const v = await d.api("GET", `${base}/memory`);
    expect(v.status).toBe(200);
    expect(v.data).toMatchObject({ cap: 30, maxLength: 600, teammates: [{ name: "claude", learned: 1 }, { name: "codex", learned: 1 }, { name: "reviewer", learned: 1 }] });
    expect(v.data.lines.map((l: any) => [l.text.split("-LINE")[0], l.scope, l.source.kind, l.date, l.withUser])).toEqual([
      ["SHARED", "board", "older", "2026-11-20", false],
      ["MOVED", "board", "meeting", "2026-11-15", false],
      ["WITHYOU", "board", "older", "2026-11-10", true],
      ["EVERYBOARD", "all", "user", null, false],
    ]);
    expect(v.data.lines[1].source).toEqual({ kind: "meeting", by: "qa-1", ticket: null, huddle: "h_abc" });
    const one = await d.api("GET", `${base}/memory/reviewer`);
    expect(one.data).toEqual({ name: "reviewer", cap: 30, maxLength: 600, lines: [{ id: expect.any(String), text: OWN.reviewer, scope: "all", source: { kind: "user", by: "you", ticket: null, huddle: null }, date: null, withUser: false }] });
    expect((await d.api("GET", "/api/profiles/nope/memory")).status).toBe(404);
    expect((await d.api("GET", `${base}/memory/Bad%20Name!`)).status).toBe(400);
  });

  test("add, edit, forget and put back a line; a run or a meeting seat can't", async () => {
    for (const h of [RUN, AGENT]) {
      expect((await d.api("POST", `${base}/memory/_all`, { text: "x" }, h)).status).toBe(403);
      expect((await d.api("DELETE", `${base}/memory/_all/abc`, undefined, h)).status).toBe(403);
      expect((await d.api("PUT", `${base}/memory/_all/abc`, { text: "x" }, h)).status).toBe(403);
      expect((await d.api("GET", `${base}/memory`, undefined, h)).status).toBe(200);
    }
    const added = await d.api("POST", `${base}/memory/_all`, { text: "Say it in one line.", withUser: true });
    expect(added.status).toBe(201);
    expect(added.data).toMatchObject({ text: "Say it in one line.", scope: "board", source: { kind: "user" }, withUser: true });
    expect((await d.api("POST", `${base}/memory/_all`, { text: "say it in one line" })).status).toBe(409);
    // Too long is refused, never cut.
    const long = await d.api("POST", `${base}/memory/_all`, { text: "x".repeat(601) });
    expect(long.status).toBe(400);
    expect(long.data.error).toBe("the line is 601 characters, over the limit of 600");
    const edited = await d.api("PUT", `${base}/memory/_all/${added.data.id}`, { text: "Say it in two lines.", withUser: false });
    expect(edited.data).toMatchObject({ text: "Say it in two lines.", withUser: false, date: added.data.date });
    expect((await d.api("PUT", `${base}/memory/_all/${added.data.id}`, { text: "y" })).status).toBe(404);
    const gone = await d.api("DELETE", `${base}/memory/_all/${edited.data.id}`);
    expect(gone.data).toEqual(edited.data);
    expect((await d.api("GET", `${base}/memory`)).data.lines).toHaveLength(4);
    expect((await d.api("POST", `${base}/memory/_all`, gone.data)).data).toEqual(gone.data);
    const own = await d.api("POST", `${base}/memory/reviewer`, { text: "Only here.", scope: "board" });
    expect(own.status).toBe(201);
    expect(readFileSync(board("huddle-notes/reviewer.md"), "utf8")).toContain("- Only here. <!-- by you, ");
    expect((await d.api("GET", `${base}/memory`)).data.teammates.at(-1)).toEqual({ name: "reviewer", learned: 2 });
  });

  test("a program the board started can't change it by leaving its header out; the user's browser and phone can", async () => {
    const body = (text: string) => `-X POST -H 'content-type: application/json' -d '{"text":"${text}"}'`;
    const url = `http://127.0.0.1:$CKANBAN_PORT${base}`;
    const command = [
      `curl -s -m 30 -o /dev/null -w '%{http_code} ' ${body("from a job")} "${url}/memory/_all"`,
      `curl -s -m 30 -o /dev/null -w '%{http_code} ' -H "Origin: http://127.0.0.1:$CKANBAN_PORT" ${body("from a job")} "${url}/memory/_all"`,
      `curl -s -m 30 -o /dev/null -w '%{http_code} ' -X PUT -H 'content-type: application/json' -d '{"notes":[]}' "${url}/huddle-notes/_all/repo"`,
      `curl -s -m 30 -o /dev/null -w '%{http_code}' "${url}/memory"`,
    ].join("; ").replaceAll("$CKANBAN_PORT", new URL(d.url).port);
    const before = readFileSync(board("learned-rules.md"), "utf8");
    const job = (await d.api("POST", `${base}/jobs`, { name: "Sneaky", at: new Date(Date.now() + 3_600_000).toISOString(), action: { kind: "command", command } })).data;
    expect((await d.api("POST", `${base}/jobs/${job.id}/run`, {})).status).toBe(200);
    const done = await until(async () => {
      const x = (await d.api("GET", `${base}/jobs/${job.id}`)).data;
      return x.state === "done" || x.state === "failed" ? x : null;
    }, 90_000, "the job");
    expect(done.result.output).toBe("403 403 403 200");
    expect(readFileSync(board("learned-rules.md"), "utf8")).toBe(before);
    const browser = await asUser(d.url, "POST", `${base}/memory/_all`, { text: "From the browser." });
    expect(browser.status).toBe(201);
    expect((await phone(d, "DELETE", `${base}/memory/_all/${browser.data.id}`)).status).toBe(200);
  }, MANY_USER_REQUESTS_MS);
});
