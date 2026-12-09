// Outside-in golden of what the chat screen gets from Claude transcripts (the AI provider layer's "no behaviour
// change" check for chat history): four real-shaped transcripts in test/fixtures/transcripts are put where Claude
// keeps them before the daemon starts, each linked to a ticket, and the answers of the conversation, agent and tool
// routes are compared with test/contract/golden/chat.json.
// - ...0001: tool steps (thinking, Read, Grep, a failed Bash, Edit, TodoWrite, the reply).
// - ...0002: sub-agents (a Task helper that finished, a background Agent that reports back by task notification), with
//   their own transcripts in <session>/subagents/.
// - ...0003: a resumed session: a first run's result, a compaction, then the next message and run.
// - ...0004: a run still going whose last line is only half written.
// To record again after a change that is meant to change the chat: CKANBAN_GOLDEN_UPDATE=1 bun test test/contract/chat-golden.test.ts
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Daemon, startDaemon } from "./daemon";

const GOLDEN = join(import.meta.dir, "golden", "chat.json");
const FIXTURES = join(import.meta.dir, "..", "fixtures", "transcripts");
const UPDATE = !!process.env.CKANBAN_GOLDEN_UPDATE;
const SLUG = "chats";
const CASES = [
  { ticket: "t_20261201_tool", session: "aaaaaaaa-1111-4111-8111-000000000001", title: "Tool steps", tools: ["toolu_read1", "toolu_bash1", "toolu_edit1"], agents: [] },
  { ticket: "t_20261201_agnt", session: "aaaaaaaa-2222-4222-8222-000000000002", title: "Sub-agents", tools: ["toolu_a1_0"], agents: ["toolu_agent1", "toolu_agent2"] },
  { ticket: "t_20261201_resm", session: "aaaaaaaa-3333-4333-8333-000000000003", title: "Resumed", tools: ["toolu_r2"], agents: [] },
  { ticket: "t_20261201_live", session: "aaaaaaaa-4444-4444-8444-000000000004", title: "Live", tools: ["toolu_l1", "toolu_l2"], agents: [] },
];

let d: Daemon;

beforeAll(async () => {
  d = await startDaemon({
    before: ({ home, claudeDir, project }) => {
      const board = join(home, "profiles", SLUG);
      mkdirSync(board, { recursive: true });
      writeFileSync(join(board, "profile.json"), JSON.stringify({ name: "Chats", slug: SLUG, path: project, createdAt: "2026-12-01T09:00:00.000Z" }, null, 2) + "\n");
      CASES.forEach((c, i) => {
        const dir = join(board, "tickets", c.ticket);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "ticket.md"), `---\nid: ${c.ticket}\ntitle: ${c.title}\nstatus: review\norder: ${i + 1}\nsessionId: ${c.session}\ncreatedAt: 2026-12-01T09:00:00.000Z\nupdatedAt: 2026-12-01T09:00:00.000Z\n---\nAbout it.\n`);
      });
      // Where Claude keeps the project folder's transcripts.
      cpSync(FIXTURES, join(claudeDir, "projects", project.replace(/[^a-zA-Z0-9]/g, "-")), { recursive: true });
    },
  });
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

/** The daemon's temp folders in an answer, named. */
function clean(v: unknown): unknown {
  let t = JSON.stringify(v);
  const root = dirname(d.home);
  for (const [p, name] of [[realpathSync(root), "<daemon>"], [root, "<daemon>"]] as const) t = t.split(p).join(name);
  return JSON.parse(t);
}

test("each transcript gives the chat screen the recorded conversation, agents and tool details", async () => {
  const tp = (id: string, rest: string) => `/api/profiles/${SLUG}/tickets/${id}${rest}`;
  const got: { label: string; value: unknown }[] = [];
  for (const c of CASES) {
    const conv = await d.api("GET", tp(c.ticket, "/conversation"));
    expect(conv.status).toBe(200);
    got.push({ label: `${c.title}: conversation`, value: clean(conv.data) });
    for (const a of c.agents) {
      const r = await d.api("GET", tp(c.ticket, `/agent/${a}`));
      expect(r.status).toBe(200);
      got.push({ label: `${c.title}: agent ${a}`, value: clean(r.data) });
    }
    for (const id of c.tools) {
      const r = await d.api("GET", tp(c.ticket, `/tool/${id}`));
      got.push({ label: `${c.title}: tool ${id}`, value: { status: r.status, data: clean(r.data) } });
    }
  }
  if (UPDATE) {
    writeFileSync(GOLDEN, JSON.stringify(got, null, 2) + "\n");
    console.log(`recorded ${GOLDEN}`);
    return;
  }
  expect(existsSync(GOLDEN)).toBe(true);
  const want = JSON.parse(readFileSync(GOLDEN, "utf8"));
  expect(got.map((g) => g.label)).toEqual(want.map((w: any) => w.label));
  for (let i = 0; i < got.length; i++) expect(got[i]).toEqual(want[i]);
}, 60_000);
