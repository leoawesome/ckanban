// Outside-in contract: a ticket parked in Done whose run asks the user something goes back to Review, so the question
// shows (a main ticket too, whose runs otherwise never move its card); one whose follow-up is blocked as well. It stays
// in Done when the run ends well, when the user closed the card during the run or closed the question, and when it is
// tracked. See done-main-loops.test.ts for the tasks of a main ticket's schedules and automations.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { readJsonl } from "./files";
import { startRoomDaemon } from "./huddle-bots";
import { phone, writeRemoteJson } from "./phone";
import { running, Scripts, scriptDir, settled, type Step, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "done-asks";
const P = `/api/profiles/${SLUG}`;
const NOTE = "Moved back from Done: it asks you a question.";
const asks: Step = { status: "questions", text: "The customer answered. **Should I send this reply?**", summary: "Waiting for your yes to a reply." };
const form: Step = { ...asks, tools: [{ name: "mcp__ckanban__ask_questions", input: { questions: [{ question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] }] } }] };
const well: Step = { status: "done", text: "Nothing new.", summary: "Nothing new." };
const stuck: Step = { status: "blocked", text: "I can't open the inbox.", summary: "No access to the inbox." };

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-doneasks-"));
  s = new Scripts(scriptDir(root));
  d = await startRoomDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1" }, before: ({ home }) => writeRemoteJson(home, true) });
  expect((await d.api("POST", "/api/profiles", { name: "Done asks", path: d.project, workspace: "folder" })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const move = async (id: string, status: string) => expect((await d.api("PATCH", `${P}/tickets/${id}`, { status })).status).toBe(200);
const notes = (id: string) => readJsonl(join(d.home, "profiles", SLUG, "tickets", id, "comments.jsonl")).filter((c) => c.text === NOTE).length;

/** A card in Done whose runs follow `steps`. A ticket made here is a main one; an ordinary one loses the mark in its file. */
async function inDone(name: string, steps: Step[], main = true): Promise<string> {
  const r = await d.api("POST", `${P}/tickets`, { title: name, body: s.set(name, steps) });
  expect(r.status).toBe(201);
  // A wake's prompt doesn't carry the ticket's body, so its script is named by a file.
  writeFileSync(join(s.dir, `${SLUG}--${r.data.id}.name`), name);
  await move(r.data.id, "done");
  if (!main) {
    const file = join(d.home, "profiles", SLUG, "tickets", r.data.id, "ticket.md");
    writeFileSync(file, readFileSync(file, "utf8").replace(/^main: true\n/m, ""));
  }
  expect(!!(await view(d, SLUG, r.data.id)).main).toBe(main);
  return r.data.id;
}
async function followUp(id: string) {
  expect((await d.api("POST", `${P}/tickets/${id}/follow-up`, { after: "2h", note: "Check the reply" })).status).toBeLessThan(300);
  expect((await d.api("POST", `${P}/tickets/${id}/follow-up/now`, {})).status).toBeLessThan(300);
}
/** Another ticket's teammate writes in `id`'s chat. */
async function message(id: string, name: string) {
  const body = s.set(`${name}-from`, [{ ...well, calls: [{ method: "POST", path: `${P}/tickets/${id}/chat`, body: { text: "The customer asks for pictures." } }] }]);
  expect((await d.api("POST", `${P}/tickets`, { title: `${name} sender`, body, status: "ready" })).status).toBe(201);
}
/** The card at rest after `n` runs, a moment later (what moves it comes just after the run's end). */
async function rest(id: string, name: string, n = 1) {
  await settled(d, SLUG, id, (t) => s.runs(name).length >= n && t.runEndedAt && !t.runStartedAt);
  await Bun.sleep(500);
  return view(d, SLUG, id);
}

for (const kind of ["main", "ordinary"]) {
  const main = kind === "main";
  test(`${kind}: a follow-up that asks brings it back`, async () => {
    const name = `follow-${kind}`;
    const id = await inDone(name, [asks], main);
    await followUp(id);
    const t = await rest(id, name);
    expect(t).toMatchObject({ status: "review", outcome: "needs_input", attention: { kind: "questions" } });
    expect(notes(id)).toBe(main ? 1 : 0);
  }, 60_000);

  test(`${kind}: a follow-up that is blocked brings it back`, async () => {
    const name = `blocked-${kind}`;
    const id = await inDone(name, [stuck], main);
    await followUp(id);
    expect(await rest(id, name)).toMatchObject({ status: "review", outcome: "blocked", attention: { kind: "blocked" } });
    expect(notes(id)).toBe(0);
  }, 60_000);

  test(`${kind}: another ticket's message that leads to a question brings it back`, async () => {
    const name = `message-${kind}`;
    const id = await inDone(name, [asks], main);
    await message(id, name);
    expect(await rest(id, name)).toMatchObject({ status: "review", outcome: "needs_input", attention: { kind: "questions" } });
    expect(notes(id)).toBe(main ? 1 : 0);
  }, 60_000);

  test(`${kind}: closed by the user while the run works, it stays in Done`, async () => {
    const name = `closed-${kind}`;
    const gate = s.gate(name);
    const id = await inDone(name, [{ ...form, waitFile: gate.file }], main);
    await move(id, "review");
    await message(id, name);
    await running(d, SLUG, id);
    await until(() => s.runs(name).length === 1, 20_000, "the run to take its step");
    await move(id, "done");
    gate.release();
    expect((await rest(id, name)).status).toBe("done");
    expect(notes(id)).toBe(0);
  }, 60_000);
}

test("main: a follow-up or a message that ends well leaves it in Done, also with an old question still open", async () => {
  const name = "well";
  const id = await inDone(name, [form, well, well]);
  await message(id, name);
  expect((await rest(id, name)).session).toMatchObject({ openQuestions: 1 });
  await move(id, "done");
  const before = notes(id);
  await followUp(id);
  expect(await rest(id, name, 2)).toMatchObject({ status: "done", outcome: "done" });
  await message(id, `${name}2`);
  expect(await rest(id, name, 3)).toMatchObject({ status: "done", outcome: "done" });
  expect(notes(id)).toBe(before);
}, 90_000);

test("main: tracked, it stays in Done when a message leads to a question", async () => {
  const name = "tracked";
  const id = await inDone(name, [asks]);
  expect((await d.api("PATCH", `${P}/tickets/${id}`, { tracking: true })).status).toBe(200);
  await message(id, name);
  expect((await rest(id, name)).status).toBe("done");
  expect(notes(id)).toBe(0);
}, 60_000);

test("main: a question the user closed doesn't bring it back when the next message ends well", async () => {
  const name = "skipped";
  const id = await inDone(name, [form, well]);
  await message(id, name);
  const asked = await rest(id, name);
  expect((await phone(d, "PUT", `${P}/tickets/${id}/closed-forms/${asked.session.openFormId}`, {})).status).toBeLessThan(300);
  await move(id, "done");
  const before = notes(id);
  await message(id, `${name}2`);
  expect((await rest(id, name, 2)).status).toBe("done");
  expect(notes(id)).toBe(before);
}, 60_000);

test("main: tracked, it stays in Done when its follow-up asks", async () => {
  const id = await inDone("tracked-follow", [asks]);
  expect((await d.api("PATCH", `${P}/tickets/${id}`, { tracking: true })).status).toBe(200);
  await followUp(id);
  expect((await rest(id, "tracked-follow")).status).toBe("done");
}, 60_000);
