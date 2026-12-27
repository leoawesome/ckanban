// Outside-in contract: a main ticket that asked the user something is still woken with each finished task's result,
// so work that doesn't need the answer goes on. The question stays open until the user answers it (or its own AI takes
// it back), the AI is told the result is no answer, and one result makes one wake. See contracts/api.md ("Work the
// board starts by itself").
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startRoomDaemon } from "./huddle-bots";
import { Scripts, type Step, scriptDir, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "asks";
const P = `/api/profiles/${SLUG}`;
const WORDS = "Round one is done. May I send the letter to the baker?";
const NOT_ANSWER = "never act as if they had said yes, above all for sending, paying, deleting or publishing";
const inWords: Step = { status: "questions", summary: "May I send it?", text: WORDS };
const inForm: Step = { status: "questions", summary: "Asked.", text: "One question.", tools: [{ name: "mcp__ckanban__ask_questions", input: { questions: [{ question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] }] } }] };
const went: Step = { status: "done", summary: "Went on with the result.", text: "Went on with the result." };
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-mainq-"));
  s = new Scripts(scriptDir(root));
  d = await startRoomDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1" } });
  expect((await d.api("POST", "/api/profiles", { name: "Asks", path: d.project, workspace: "folder" })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const say = async (id: string, text: string) => expect((await d.api("POST", `${P}/tickets/${id}/chat`, { text })).status).toBe(202);
const rest = (id: string, name: string, n: number) => until(async () => {
  const t = await view(d, SLUG, id);
  return s.runs(name).length >= n && !t.running && !(t.queued ?? []).length ? t : null;
}, 20_000, `run ${n} of ${name}`);

/** A main ticket that a first task's result woke and that then asked, while one task per `tasks` still works; each of
 *  them ends when its gate opens. */
async function asking(name: string, steps: Step[], tasks: Step[]) {
  const main = (await d.api("POST", `${P}/tickets`, { title: `Main ${name}`, body: s.set(name, steps), main: true })).data.id as string;
  writeFileSync(join(s.dir, `${SLUG}--${main}.name`), name);
  expect((await d.api("PATCH", `${P}/tickets/${main}`, { status: "review" })).status).toBe(200);
  const gates = [];
  for (const [i, end] of [...tasks, { status: "done", summary: "First." } as Step].entries()) {
    const gate = s.gate(`${name}-${i}`);
    const r = await d.api("POST", `${P}/tickets`, { title: `Task ${i}`, body: s.set(`${name}-task${i}`, [{ ...end, waitFile: gate.file }]), partOf: main, kind: "explore", mode: "auto", status: "ready" });
    expect(r).toMatchObject({ status: 201 });
    gates.push(gate);
  }
  for (const i of gates.keys()) await until(() => s.runs(`${name}-task${i}`).length === 1, 20_000, `task ${i} to work`);
  gates.pop()!.release();
  await rest(main, name, 1);
  const asked = await until(async () => { const t = await view(d, SLUG, main); return t.plan?.state === "stuck" ? t : null; }, 20_000, "the plan to wait for the answer");
  expect(asked.attention).toMatchObject({ kind: "questions" });
  return { main, gates };
}

test("a question asked in words: each finished or failed task wakes it once, and the question stays", async () => {
  const { main, gates } = await asking("words", [inWords, went, went, went], [{ status: "done", summary: "Seven yeses." }, { status: "blocked", summary: "No access." }]);
  gates[0].release();
  const woken = await rest(main, "words", 2);
  const told = s.runs("words")[1].prompt;
  expect(told).toContain("Seven yeses.");
  expect(told).toContain("May I send the letter to the baker?");
  expect(told).toContain(NOT_ANSWER);
  // Its run ended "done" without asking again: the board keeps the question.
  expect(woken.attention).toMatchObject({ kind: "questions", label: "Needs your answer" });
  await pause(1500);
  expect(s.runs("words").length).toBe(2);

  gates[1].release();
  await rest(main, "words", 3);
  expect(s.runs("words")[2].prompt).toContain("No access.");
  expect(s.runs("words")[2].prompt).toContain("May I send the letter to the baker?");
  await pause(1500);
  expect(s.runs("words").length).toBe(3);
  expect((await view(d, SLUG, main)).attention).toMatchObject({ kind: "questions", label: "Needs your answer" });

  // The user's answer ends it.
  await say(main, "Yes, send it");
  const answered = await rest(main, "words", 4);
  expect(answered.attention?.kind).not.toBe("questions");
  expect(answered.askedInWords ?? null).toBeNull();
}, 90_000);

test("a question form stays open and answerable after the wake", async () => {
  const { main, gates } = await asking("form", [inForm, went, went], [{ status: "done", summary: "Seven yeses." }]);
  const form = (await view(d, SLUG, main)).session.openFormId;
  gates[0].release();
  const woken = await rest(main, "form", 2);
  expect(s.runs("form")[1].prompt).toContain("Seven yeses.");
  expect(s.runs("form")[1].prompt).toContain("Which colour?");
  expect(s.runs("form")[1].prompt).toContain(NOT_ANSWER);
  expect(woken.session).toMatchObject({ openQuestions: 1, openFormId: form });
  expect(woken.attention).toMatchObject({ kind: "questions", label: "Answer 1 question" });
  await pause(1500);
  expect(s.runs("form").length).toBe(2);
  await say(main, "My answers:\n- Which colour? → Red");
  const answered = await rest(main, "form", 3);
  expect(answered.session.openQuestions).toBe(0);
  expect(answered.attention?.kind).not.toBe("questions");
}, 60_000);

test("its AI takes a question asked in words back when something settled it", async () => {
  const settle: Step = { ...went, calls: [{ method: "POST", path: `${P}/tickets/{ticket}/close-question`, body: { why: "The baker wrote first." } }] };
  const { main, gates } = await asking("settle", [inWords, settle], [{ status: "done", summary: "The baker wrote." }]);
  gates[0].release();
  const woken = await rest(main, "settle", 2);
  expect(s.out("settle").at(-1)!.status).toBe(200);
  expect(woken.attention?.kind).not.toBe("questions");
}, 60_000);

test("the user's answer while the woken run works counts", async () => {
  const gate = s.gate("midrun");
  const { main, gates } = await asking("mid", [inWords, { ...went, waitFile: gate.file }, went], [{ status: "done", summary: "Seven yeses." }]);
  gates[0].release();
  await until(async () => s.runs("mid").length === 2 && (await view(d, SLUG, main)).running, 20_000, "the wake");
  expect((await view(d, SLUG, main)).attention).toMatchObject({ kind: "questions", label: "Needs your answer" });
  await say(main, "Yes, send it");
  gate.release();
  const end = await rest(main, "mid", 2);
  expect(end.attention?.kind).not.toBe("questions");
}, 60_000);
