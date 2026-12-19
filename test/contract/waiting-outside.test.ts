// Outside-in contract: a run that ends with status "questions" but asks nothing, on a ticket with a follow-up set, is
// only waiting for someone else: it ends as "done" (Review, follow-up kept, no done check, moves only on request), so no
// "Needs your answer". Any sign of a question keeps `needs_input`. Uses the fake Claude's per-ticket scripts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { Scripts, type Step, scriptDir, settled, sh } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "waits";
const T = `/api/profiles/${SLUG}/tickets`;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-waits-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({
    env: { FAKE_SCRIPT_DIR: s.dir },
    before: ({ project }) => {
      mkdirSync(project, { recursive: true });
      sh(["git", "init", "-q", "-b", "main"], project);
      if (!existsSync(join(project, "README.md"))) writeFileSync(join(project, "README.md"), "# Contract test project\n");
      sh(["git", "add", "-A"], project);
      sh(["git", "commit", "-q", "-m", "first"], project);
    },
  });
  expect((await d.api("POST", "/api/profiles", { name: "Waits", path: d.project })).status).toBe(201);
  // A check that always fails: a ticket it runs on ends "blocked".
  expect((await d.api("PATCH", `/api/profiles/${SLUG}`, { doneCheck: "false" })).status).toBe(200);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const followUp = { method: "POST", path: `${T}/{ticket}/follow-up`, body: { after: "3h", note: "Check for the customer's sizes", cancelOnReply: false } };
// The reply of the run this was reported on.
const WAITING = "I told the customer at 14:37 that the back wall can be marble-look laminate. The message was delivered.\n\nWe're now waiting for their sizes. I'll check at 17:30, and once they're in I'll draft the price message for your father.";
const waits = (more: Step = {}): Step => ({ status: "questions", text: WAITING, summary: "Told the customer. Waiting for their sizes; I'll check at 17:30.", calls: [followUp], ...more });

let n = 0;
/** A plain ticket (not a main ticket) that runs these steps. */
async function start(steps: Step[]): Promise<string> {
  const r = await d.api("POST", T, { title: `Enquiry ${++n}`, body: `Reply to the customer. ${s.set(`w${n}`, steps)}`, status: "backlog", mode: "auto" });
  expect(r.status).toBe(201);
  const go = await d.api("PATCH", `${T}/${r.data.id}`, { status: "ready", oneSession: true });
  expect(go.data).toMatchObject({ main: false });
  return r.data.id;
}
const ended = (id: string, runs = 1) => settled(d, SLUG, id, (t) => t.runCount === runs);
async function outcome(step: Step): Promise<string> {
  const t = await ended(await start([step]));
  expect(t.status).toBe("review");
  expect(t.followUp?.note ?? null).toBe(step.calls?.length ? followUp.body.note : null);
  return t.outcome;
}

describe("a run that only waits for someone else", () => {
  test("ends done in Review with its follow-up, and no 'Needs your answer'", async () => {
    const t = await ended(await start([waits()]));
    expect(t.outcome).toBe("done");
    expect(t.status).toBe("review");
    expect(t.followUp.note).toBe(followUp.body.note);
    expect(t.attention?.label).not.toBe("Needs your answer");
  }, 60_000);

  test("its changed files don't start the done check, and its own move to Done still happens", async () => {
    const id = await start([waits({ writes: { "draft.md": "Dear customer" }, calls: [followUp, { method: "PATCH", path: `${T}/{ticket}`, body: { status: "done" } }] })]);
    const t = await settled(d, SLUG, id, t => t.status === "done");
    expect(s.out(`w${n}`).map((c) => [c.status, c.data.error ?? null])).toEqual([[201, null], [200, null]]);
    expect(t).toMatchObject({ outcome: "done", status: "done" });
    expect(t.doneChecks ?? []).toEqual([]);
    expect(t.followUp.note).toBe(followUp.body.note);
  }, 60_000);

  test("woken from Done by its follow-up, it stays in Review", async () => {
    const id = await start([{}, waits()]);
    await ended(id);
    expect((await d.api("PATCH", `${T}/${id}`, { status: "done" })).status).toBe(200);
    expect((await d.api("POST", `${T}/${id}/follow-up`, { after: "2h", note: "Look again" })).status).toBe(201);
    expect((await d.api("POST", `${T}/${id}/follow-up/now`, {})).status).toBe(202);
    const t = await ended(id, 2);
    expect(t).toMatchObject({ outcome: "done", status: "review" });
    expect(t.followUp.note).toBe(followUp.body.note);
  }, 60_000);
});

describe("still a question for the user", () => {
  const cases: [string, Step][] = [
    ["a question mark", waits({ text: "The customer wants quartz. Is that OK?" })],
    ["a question mark only in the summary", waits({ summary: "Is quartz OK for the counter?" })],
    ["a bold request without a question mark", waits({ text: "Father hasn't answered yet. **Tell me what he says and I'll write the reply.**" })],
    ["tap replies only", waits({ text: 'The reply is drafted.\n\n<ckanban-replies>["ok send", "Make it shorter"]</ckanban-replies>' })],
    ["an open form", waits({ tools: [{ name: "mcp__ckanban__ask_questions", input: { questions: [{ question: "Marble or quartz", options: [{ label: "Marble" }, { label: "Quartz", recommended: true }] }] } }] })],
    ["a card to answer", waits({ tools: [{ name: "mcp__ckanban__propose_delete", input: { ids: ["t_20260101_aaaa"], reason: "Old" } }] })],
    ["an empty reply", waits({ text: "" })],
    ["no follow-up set", waits({ calls: [] })],
  ];
  for (const [name, step] of cases) test(name, async () => expect(await outcome(step)).toBe("needs_input"), 60_000);

  test("a question from before that the user hasn't answered; once they wrote, it only waits", async () => {
    const id = await start([waits({ text: "Is quartz OK?" }), waits(), waits()]);
    expect((await ended(id)).outcome).toBe("needs_input");
    expect((await d.api("POST", `${T}/${id}/follow-up/now`, {})).status).toBe(202);
    expect((await ended(id, 2)).outcome).toBe("needs_input");
    expect((await d.api("POST", `${T}/${id}/chat`, { text: "Quartz is fine, tell them." })).status).toBe(202);
    expect((await ended(id, 3)).outcome).toBe("done");
  }, 60_000);
});
