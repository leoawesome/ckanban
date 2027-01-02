// Outside-in contract: ⌘K's chat search across every board's tickets (`GET /api/chat-search`), answered from the
// daemon's background index of user and Claude messages. Tickets and transcripts are written as files before the
// daemon starts (no runs). See contracts/api.md "Profiles" and contracts/data-files.md (`chat-index/`).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";

let d: Daemon;
const A = "alpha";
const B = "beta";
const S1 = "44444444-4444-4444-8444-444444444441";
const S2 = "44444444-4444-4444-8444-444444444442";
const S3 = "44444444-4444-4444-8444-444444444443";

const line = (o: unknown) => JSON.stringify(o) + "\n";
const user = (uuid: string, at: string, content: unknown) => line({ type: "user", uuid, timestamp: at, message: { role: "user", content } });
const reply = (uuid: string, at: string, text: string) =>
  line({ type: "assistant", uuid, timestamp: at, message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text }] } });
const toolUse = (uuid: string, at: string) =>
  line({ type: "assistant", uuid, timestamp: at, message: { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "grep walrus" } }] } });
const toolResult = (uuid: string, at: string) => user(uuid, at, [{ type: "tool_result", tool_use_id: "tu1", content: "walrus tusk in a file" }]);

const projectDir = (claudeDir: string, project: string) => join(claudeDir, "projects", project.replace(/[^a-zA-Z0-9]/g, "-"));

function board(home: string, slug: string, project: string) {
  mkdirSync(join(home, "profiles", slug), { recursive: true });
  writeFileSync(join(home, "profiles", slug, "profile.json"), JSON.stringify({ name: slug.toUpperCase(), slug, path: project, createdAt: "2026-11-01T09:00:00.000Z" }, null, 2) + "\n");
}

function ticket(home: string, slug: string, id: string, fields: string) {
  const dir = join(home, "profiles", slug, "tickets", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ticket.md"), `---\nid: ${id}\n${fields}createdAt: 2026-11-01T09:00:00.000Z\nupdatedAt: 2026-11-01T09:00:00.000Z\n---\nAbout it.\n`);
}

let home = "";

beforeAll(async () => {
  d = await startDaemon({
    before: ({ home: h, claudeDir, project }) => {
      home = h;
      board(h, A, project);
      board(h, B, project);
      ticket(h, A, "t_20261101_cs01", `title: Walrus plan\nstatus: done\norder: 1\nsessionId: ${S1}\n`);
      ticket(h, B, "t_20261101_cs02", `title: Other board\nstatus: backlog\norder: 1\nsessionId: ${S2}\n`);
      ticket(h, A, "t_20261101_cs03", `title: Hidden task\nstatus: done\norder: 2\ntool: true\nparentId: t_20261101_cs01\nsessionId: ${S3}\n`);
      const dir = projectDir(claudeDir, project);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${S1}.jsonl`), [
        user("a1", "2026-11-01T10:00:00.000Z", "should we keep the walrus in the Tusk index?<ckanban-context>walrus rules nobody typed</ckanban-context>"),
        reply("window", "2026-11-01T10:00:30.000Z", "It takes time. " + "More details. ".repeat(40) + "Other bakeries do it too."),
        toolUse("a2", "2026-11-01T10:01:00.000Z"),
        toolResult("a3", "2026-11-01T10:02:00.000Z"),
        reply("a4", "2026-11-01T10:03:00.000Z", "Yes: the walrus stays, tusks are indexed nightly."),
      ].join(""));
      writeFileSync(join(dir, `${S2}.jsonl`), reply("b1", "2026-11-02T10:00:00.000Z", "Tusk index for the walrus, on another board."));
      writeFileSync(join(dir, `${S3}.jsonl`), reply("c1", "2026-11-03T10:00:00.000Z", "The task found a walrus tusk too."));
    },
  });
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const search = (q: string, headers?: Record<string, string>) => d.api("GET", `/api/chat-search?q=${encodeURIComponent(q)}`, undefined, headers);

describe("chat search across boards", () => {
  test("finds messages with every word (word starts, any order and case), newest first, on every board", async () => {
    // The first search starts the first pass at once; it answers when that pass has read the chats.
    const r = await until(async () => {
      const r = await search("WALRUS tusk");
      return r.status === 200 && !r.data.indexing && r.data.total === 4 ? r : null;
    }, 20_000, "the chat index");
    expect(r.data.hits.map((h: any) => [h.board, h.ticketId, h.uuid, h.who])).toEqual([
      [A, "t_20261101_cs03", "c1", "claude"],
      [B, "t_20261101_cs02", "b1", "claude"],
      [A, "t_20261101_cs01", "a4", "claude"],
      [A, "t_20261101_cs01", "a1", "you"],
    ]);
    // A task without a card of its own opens in its main ticket.
    expect(r.data.hits[0]).toMatchObject({ title: "Hidden task", openIn: "t_20261101_cs01", status: "done" });
    expect(r.data.hits[1].openIn).toBeUndefined();
    // Only what the user typed: the board's context block and tool output aren't searched.
    expect(r.data.hits[3].snippet).toBe("should we keep the walrus in the Tusk index?");
    expect((await search("nobody typed")).data.total).toBe(0);
    expect((await search("grep walrus")).data.total).toBe(0);
    expect((await search("bakeries do it")).data.hits[0].snippet).toContain("bakeries do it");
    // Every word must be there.
    expect((await search("walrus nightly")).data.hits.map((h: any) => h.uuid)).toEqual(["a4"]);
    // A word matches at a word's start only.
    expect((await search("alrus")).data.total).toBe(0);
    expect((await search("")).data).toMatchObject({ hits: [], total: 0 });
    // Each searched session is saved for the next start.
    expect(existsSync(join(home, "chat-index", `${S1}.json`))).toBe(true);
  }, 30_000);

  test("is for the page only: a run or a huddle helper is refused", async () => {
    expect((await search("walrus", { "x-ckanban-run": `${A}/t_20261101_cs01` })).status).toBe(403);
    expect((await search("walrus", { "x-ckanban-huddle-agent": "1" })).status).toBe(403);
  });

  test("limit caps the hits; at most two a ticket", async () => {
    const r = await d.api("GET", "/api/chat-search?q=walrus&limit=1");
    expect(r.data.hits.length).toBe(1);
    expect(r.data.total).toBe(4);
  });
});
