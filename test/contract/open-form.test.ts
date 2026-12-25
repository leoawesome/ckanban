// Outside-in contract: the user's open questions form and messages other tickets' AIs write into the chat. Another
// ticket's message leaves the form open and answerable (the AI is told so); the ticket's own main ticket answers for
// the user, so its message closes it, also one sent while a run works. See contracts/api.md (`GET .../conversation`).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startRoomDaemon } from "./huddle-bots";
import { Scripts, type Step, scriptDir, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "forms";
const P = `/api/profiles/${SLUG}`;
const NOTE = "Your questions form is still open. Ask again only if this message changes the questions; a new form replaces it.";
const QUESTIONS = [{ question: "Which colour?", options: [{ label: "Red", recommended: true }, { label: "Blue" }] }];
const ask: Step = { status: "questions", summary: "Asked.", text: "One question.", tools: [{ name: "mcp__ckanban__ask_questions", input: { questions: QUESTIONS } }] };
const done: Step = { status: "done", summary: "Read it.", text: "Read it." };

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-forms-"));
  s = new Scripts(scriptDir(root));
  d = await startRoomDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1" } });
  expect((await d.api("POST", "/api/profiles", { name: "Forms", path: d.project, workspace: "folder" })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const make = async (title: string, script: string, steps: Step[], extra: Record<string, unknown> = {}) => {
  const r = await d.api("POST", `${P}/tickets`, { title, body: s.set(script, steps), ...extra });
  expect(r.status).toBe(201);
  return r.data.id as string;
};
const say = async (id: string, text: string) => expect((await d.api("POST", `${P}/tickets/${id}/chat`, { text })).status).toBe(202);
/** The ticket after its nth run of script `name`, at rest. */
const after = (id: string, name: string, n: number) => until(async () => {
  const t = await view(d, SLUG, id);
  return s.runs(name).length >= n && !t.running && !(t.queued ?? []).length && t.status !== "in_progress" ? t : null;
}, 20_000, `run ${n} of ${name}`);
const messageTo = (id: string, text: string): Step => ({ ...done, calls: [{ method: "POST", path: `${P}/tickets/${id}/chat`, body: { text } }] });

test("another ticket's message leaves the form open, and its answers still answer it", async () => {
  const asker = await make("Asker", "asker", [ask, done, done, done]);
  await say(asker, "Plan it");
  const asked = await after(asker, "asker", 1);
  expect(asked.attention).toMatchObject({ kind: "questions", label: "Answer 1 question" });
  const form = asked.session.openFormId;

  const other = await make("Other", "other", [messageTo(asker, "The header moved."), messageTo(asker, "It moved again.")]);
  for (const n of [1, 2]) {
    await say(other, "Tell it");
    await after(other, "other", n);
    const told = await after(asker, "asker", 1 + n);
    expect(s.out("other").at(-1)!.status).toBe(202);
    expect(told.session).toMatchObject({ openQuestions: 1, openFormId: form });
    expect(told.attention).toMatchObject({ kind: "questions", label: "Answer 1 question" });
    expect(told.closedForms ?? {}).toEqual({});
    expect(s.runs("asker")[n].prompt).toContain(NOTE);
  }
  const entries = (await d.api("GET", `${P}/tickets/${asker}/conversation`)).data.entries;
  expect(entries.filter((e: any) => e.peer).map((e: any) => [e.text, e.peer.ticketId, e.keepsForm])).toEqual([["The header moved.", other, true], ["It moved again.", other, true]]);

  await say(asker, "My answers:\n- Which colour? → Red");
  const answered = await after(asker, "asker", 4);
  expect(answered.session.openQuestions).toBe(0);
  expect(answered.attention?.kind).not.toBe("questions");
  expect(s.runs("asker")[3].prompt).not.toContain(NOTE);
}, 60_000);

test("the user's own typed message still closes it", async () => {
  const id = await make("Typed", "typed", [ask, done]);
  await say(id, "Plan it");
  await after(id, "typed", 1);
  await say(id, "Forget it, take blue");
  expect((await after(id, "typed", 2)).session.openQuestions).toBe(0);
  expect(s.runs("typed")[1].prompt).toContain("Questions form not answered");
}, 60_000);

test("its own main ticket's message answers for the user, also while a run works", async () => {
  const main = await make("Main", "main", []);
  expect((await d.api("PATCH", `${P}/tickets/${main}`, { main: true })).status).toBe(200);
  const gate = s.gate("busy");
  const task = await make("Task", "task", [ask, done, ask, { ...done, waitFile: gate.file }, done], { partOf: main });
  s.set("main", [messageTo(task, "Take red."), messageTo(task, "Take blue.")]);
  await say(task, "Go");
  expect((await after(task, "task", 1)).session.openQuestions).toBe(1);

  await say(main, "Answer it");
  const told = await after(task, "task", 2);
  expect(told.session.openQuestions).toBe(0);
  expect(told.attention?.kind).not.toBe("questions");
  expect(s.runs("task")[1].prompt).toContain("Take red.");
  expect(s.runs("task")[1].prompt).not.toContain(NOTE);

  // Asked again; another ticket's message starts a run that leaves the form open, and the main ticket answers meanwhile.
  await say(task, "Go on");
  const form = (await after(task, "task", 3)).session.openFormId;
  expect(form).toBeString();
  const other = await make("Another", "another", [messageTo(task, "News.")]);
  await say(other, "Tell it");
  await until(async () => s.runs("task").length >= 4 && (await view(d, SLUG, task)).running, 20_000, "the task's run");
  await say(main, "Answer it");
  // The stand-in AI reads what was sent meanwhile once its gate opens.
  await until(() => s.out("main").length === 2, 20_000, "the main ticket's message");
  gate.release();
  const closed = await until(async () => (await view(d, SLUG, task)).closedForms?.[form], 20_000, "the form to close");
  expect(closed).toEqual({ at: expect.any(String), by: "main", ticketId: main, run: expect.any(String), sessionId: expect.any(String) });
  const end = await after(task, "task", 4);
  expect(end.attention?.kind).not.toBe("questions");
  // The AI isn't told that the user pressed Skip.
  await say(task, "And now?");
  await after(task, "task", 5);
  expect(s.runs("task")[4].prompt).not.toContain("pressed Skip");
}, 90_000);

test("an AI takes back its own question while it works: its own form only, recorded as by the AI, and the user can still type an answer", async () => {
  const back = (id: string, why: string | null = "The build passed, so the restart isn't needed."): NonNullable<Step["calls"]>[number] => ({ method: "POST", path: `${P}/tickets/${id}/close-question`, body: { why } });
  const gate = s.gate("settled");
  const asker = await make("Settled", "settled", [ask, { ...done, calls: [back("{ticket}")], waitFile: gate.file }, done, done]);
  await say(asker, "Plan it");
  const form = (await after(asker, "settled", 1)).session.openFormId;

  // Another ticket's AI can't, and neither can the user's page: they have Skip.
  const other = await make("Meddler", "meddler", [{ ...done, calls: [back(asker), back("{ticket}")] }]);
  await say(other, "Close it");
  await after(other, "meddler", 1);
  expect(s.out("meddler").map((c) => c.status)).toEqual([403, 409]);
  expect((await d.api("POST", `${P}/tickets/${asker}/close-question`, { why: "x" })).status).toBe(403);
  expect((await view(d, SLUG, asker)).attention).toMatchObject({ kind: "questions" });

  // Woken by the board, it settles the question in the middle of its run.
  expect((await d.api("POST", `${P}/tickets/${asker}/follow-up`, { after: "2h", note: "Check the build" })).status).toBe(201);
  expect((await d.api("POST", `${P}/tickets/${asker}/follow-up/now`, {})).status).toBe(202);
  const working = await until(async () => { const t = await view(d, SLUG, asker); return t.closedForms?.[form] ? t : null; }, 20_000, "the form to close");
  expect(working.running).toBe(true);
  expect(working.closedForms[form]).toEqual({ at: expect.any(String), by: "ai", why: "The build passed, so the restart isn't needed.", run: expect.any(String), sessionId: expect.any(String) });
  gate.release();
  const end = await after(asker, "settled", 2);
  expect(end.closedForms[form].by).toBe("ai");
  expect(end.attention?.kind).not.toBe("questions");

  // An answer typed anyway is a plain message: nobody is told that the user pressed Skip or left the form.
  await say(asker, "Restart it all the same");
  await after(asker, "settled", 3);
  expect(s.runs("settled")[2].prompt).toContain("Restart it all the same");
  expect(s.runs("settled")[2].prompt).not.toMatch(/pressed Skip|Questions form not answered/);
}, 60_000);

test("a reply that leaves the card where it was doesn't put back a question the AI took back in it", async () => {
  for (const settles of [true, false]) {
    const name = settles ? "stay-settled" : "stay-open";
    const id = await make(name, name, [ask, { ...done, text: "Nothing to do.\n<ckanban-stay/>", calls: settles ? [{ method: "POST", path: `${P}/tickets/{ticket}/close-question`, body: { why: "The shop picked red." } }] : [] }], { status: "ready", mode: "auto" });
    expect(await after(id, name, 1)).toMatchObject({ status: "review", outcome: "needs_input" });
    const other = await make(`${name} news`, `${name}-news`, [messageTo(id, "The shop picked red.")]);
    await say(other, "Tell it");
    const end = await after(id, name, 2);
    expect({ status: end.status, outcome: end.outcome, kind: end.attention?.kind }).toEqual(settles ? { status: "review", outcome: null, kind: "review" } : { status: "review", outcome: "needs_input", kind: "questions" });
  }
}, 60_000);

test("a question the AI didn't take back stays when its later runs end, and a reason is needed", async () => {
  const back = (why?: unknown) => ({ method: "POST", path: `${P}/tickets/{ticket}/close-question`, body: { why } });
  // The stand-in's form ids are its tool calls' places in a run: each form gets its own.
  const pad = (n: number) => Array.from({ length: n }, () => ({ name: "Bash", input: { command: "true" } }));
  const id = await make("Valid", "valid", [ask, { ...done, calls: [back(), back("  "), back("x".repeat(201))] },
    { ...ask, status: "done", tools: [...pad(1), ...ask.tools!], calls: [back("Settled by the build.")] }, { ...ask, tools: [...pad(2), ...ask.tools!] }]);
  await say(id, "Plan it");
  const form = (await after(id, "valid", 1)).session.openFormId;
  expect((await d.api("POST", `${P}/tickets/${id}/follow-up`, { after: "2h", note: "Look again" })).status).toBe(201);
  expect((await d.api("POST", `${P}/tickets/${id}/follow-up/now`, {})).status).toBe(202);
  const later = await after(id, "valid", 2);
  expect(s.out("valid").map((c) => c.status)).toEqual([400, 400, 400]);
  expect(later).toMatchObject({ outcome: "done", attention: { kind: "questions", label: "Answer 1 question" }, session: { openQuestions: 1, openFormId: form } });
  expect(later.closedForms ?? {}).toEqual({});

  // One asked in this very run can be taken back too; the next question asks as ever.
  await say(id, "Go on");
  const same = await after(id, "valid", 3);
  expect(s.out("valid").at(-1)!.status).toBe(200);
  expect(Object.keys(same.closedForms)).toEqual([same.session.openFormId]);
  expect(same.attention?.kind).not.toBe("questions");
  await say(id, "And then?");
  expect((await after(id, "valid", 4)).attention).toMatchObject({ kind: "questions", label: "Answer 1 question" });
}, 60_000);

test("a schedule's task tells its main ticket about a fault: that wakes it in Review and in Done, and its form stays open", async () => {
  const FAULT = "New messages stopped arriving on Tuesday; restart the watcher.";
  const RULE = "Ending done doesn't tell your main ticket anything.";
  for (const column of ["review", "done"]) {
    const main = await make(`Desk ${column}`, `desk-${column}`, [column === "review" ? ask : done, done], { main: true });
    // A wake's prompt doesn't carry the ticket's body, so its script is named by a file.
    writeFileSync(join(s.dir, `${SLUG}--${main}.name`), `desk-${column}`);
    await say(main, "Look after the desk");
    const form = (await after(main, `desk-${column}`, 1)).session?.openFormId;
    expect((await d.api("PATCH", `${P}/tickets/${main}`, { status: column })).status).toBe(200);
    const sched = (await d.api("POST", `${P}/schedules`, { name: `Check ${column}`, title: "Desk check", body: s.set(`check-${column}`, [messageTo(main, FAULT)]), cron: "0 9 * * 1", partOf: main })).data;
    expect((await d.api("POST", `${P}/schedules/${sched.id}/run`, {})).status).toBeLessThan(300);
    const told = await after(main, `desk-${column}`, 2);
    expect(s.runs(`check-${column}`)[0].prompt).toContain(RULE);
    expect(s.runs(`desk-${column}`)[1].prompt).toContain(FAULT);
    expect(s.runs(`desk-${column}`)).toHaveLength(2);
    if (column === "review") expect(told.session).toMatchObject({ openQuestions: 1, openFormId: form });
    expect(told.status).toBe(column);
  }
}, 60_000);

test("a main ticket's form shows while its tasks work: one wait, kept when a finished task wakes the main ticket, until the user answers", async () => {
  const [first, second] = [s.gate("part-one"), s.gate("part-two")];
  const task = (title: string, file: string): NonNullable<Step["calls"]>[number] =>
    ({ method: "POST", path: `${P}/tickets`, body: { title, body: s.set(title.toLowerCase().replace(" ", "-"), [{ ...done, waitFile: file }]) } });
  const main = await make("Shop", "shop", [{ ...done, calls: [task("Part one", first.file), task("Part two", second.file)] }, { ...ask, status: "done" }, done, done, done], { main: true });
  writeFileSync(join(s.dir, `${SLUG}--${main}.name`), "shop");
  const waits = (): any[] => (existsSync(join(d.home, "waits.json")) ? Object.values(JSON.parse(readFileSync(join(d.home, "waits.json"), "utf8")).records) : []).filter((r: any) => r.ticketId === main && r.kind === "questions");
  const shows = { plan: { state: "running" }, attention: { kind: "questions", label: "Answer 1 question" }, session: { openQuestions: 1 } };

  expect((await d.api("PATCH", `${P}/tickets/${main}`, { status: "ready" })).status).toBe(200);
  await until(async () => s.out("shop").length === 2 && !(await view(d, SLUG, main)).running, 20_000, "the run that makes the tasks");
  expect(s.out("shop").map((c) => c.status)).toEqual([201, 201]);
  await say(main, "How is it going?");
  await until(async () => s.runs("shop").length === 2 && !(await view(d, SLUG, main)).running, 20_000, "the run that asks");
  await until(async () => (await view(d, SLUG, main)).attention?.kind === "questions", 20_000, "the question on the card");
  expect(await view(d, SLUG, main)).toMatchObject(shows);
  await until(() => waits().length === 1 || null, 20_000, "the wait");

  first.release();
  await until(async () => s.runs("shop").length >= 3 && !(await view(d, SLUG, main)).running, 30_000, "the wake by the first task");
  await until(async () => (await view(d, SLUG, main)).attention?.kind === "questions", 20_000, "the question after the wake");
  expect(await view(d, SLUG, main)).toMatchObject(shows);
  // Longer than the helper takes to see a change: a wait closed by the wake's run would be in the file by now.
  await new Promise((r) => setTimeout(r, 3000));
  expect(waits().map((r) => r.closedAt ?? null)).toEqual([null]);

  await say(main, "My answers:\n- Which colour? → Red");
  await until(() => waits().every((r) => r.closedAt) || null, 20_000, "the wait to end");
  expect(waits().map((r) => r.closedWhy)).toEqual(["answered"]);
  expect((await view(d, SLUG, main)).session.openQuestions).toBe(0);
  second.release();
}, 120_000);
