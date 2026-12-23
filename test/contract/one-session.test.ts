// Outside-in contract: an eligible main ticket defaults to one session (contracts/api.md, PATCH oneSession). On the
// fake Claude (test/fixtures/fake-claude.ts, per-ticket scripts via FAKE_SCRIPT_DIR):
// - run path: a main ticket's own run asks with oneSession; when that run ends the ticket turns plain and a work run
//   continues the same session, in the same folder, with edit tools on and the one-session line in its prompt;
// - Planning path: the chat can ask directly, or the user's start (status ready + oneSession) switches it before the first work run;
// - a main ticket with a task is refused on both paths and stays a main ticket;
// - a tool ticket's own run gets 409, a made-up huddle seat 403; another ticket's run may only start it that way (400
//   without status ready).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startRoomDaemon as startDaemon } from "./huddle-bots";
import { parseTicketFile, readJsonl } from "./files";
import { Scripts, scriptDir, settled, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "one";
const T = `/api/profiles/${SLUG}/tickets`;
const NOTE = "This ticket will run in one session without separate tasks.";
const LINE = "This ticket now runs as one session: the earlier advice to hand larger work to tasks no longer applies. Do the work yourself, run the checks and land it as the rules above say.";
// The advice on splitting work (23 Dec 2026): parallel work preferably as tasks, the rest in order in one session; extra
// agents may write code too, a task is easier to follow. Every rendered prompt that can lead to work carries it.
const PARALLEL = "Prefer tasks for parts of the work that run at the same time; a session doing the work itself usually does its parts one after the other.";
const HELPERS = "Extra agents you start yourself (subagents, such as the Agent tool) may search, write code, build and test. For writing code prefer a task ticket";
const hasSplitRule = (text: string | null | undefined) => {
  expect(text).toContain(PARALLEL);
  expect(text).toContain(HELPERS);
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-one-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  expect((await d.api("POST", "/api/profiles", { name: "One", path: d.project })).status).toBe(201);
  // Set a different legacy mainModel to catch any run that still uses it.
  expect((await d.api("PATCH", `/api/profiles/${SLUG}`, { model: "sonnet", mainModel: "opus", effort: "high" })).status).toBe(200);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const meta = (id: string) => parseTicketFile(readFileSync(join(d.home, "profiles", SLUG, "tickets", id, "ticket.md"), "utf8")).meta;
const notes = (id: string) => readJsonl(join(d.home, "profiles", SLUG, "tickets", id, "comments.jsonl")).map((c: any) => c.text);
const disallowed = (args: string[]) => (args.includes("--disallowedTools") ? args[args.indexOf("--disallowedTools") + 1].split(",") : []);
const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const sessionOf = (args: string[]) => args[args.indexOf(args.includes("--resume") ? "--resume" : "--session-id") + 1];
const oneSession = { method: "PATCH", path: `${T}/{ticket}`, body: { oneSession: true } };

async function create(title: string, body: string, status: string, extra: Record<string, unknown> = {}): Promise<any> {
  const r = await d.api("POST", T, { title, body, status, mode: "auto", ...extra });
  expect(r.status).toBe(201);
  return r.data;
}

describe("one session by default", () => {
  test("run path: the main ticket asks during its run, turns plain when it ends, and a work run continues the same session with edits on", async () => {
    const tag = s.set("run", [{ calls: [oneSession], summary: "I'll do it myself in one session." }, { files: { "small.txt": "done\n" }, summary: "Changed small.txt." }]);
    const t = await create("Browser preview", `Add zoom and scrolling, check both, then release. ${tag}`, "ready");
    expect(t.main).toBe(true);
    const done = await until(async () => {
      const v = await view(d, SLUG, t.id);
      return s.runs("run").length === 2 && !v.running && v.status === "review" ? v : null;
    }, 45_000, "the work run after the switch");

    // The run's call was stored for its end, not applied mid-run.
    const out = s.out("run");
    expect(out[0]).toMatchObject({ status: 200, data: { oneSession: "requested", main: true } });

    const [first, second] = s.runs("run");
    expect(flag(first.args, "--append-system-prompt")).toContain("Default to one session");
    hasSplitRule(flag(first.args, "--append-system-prompt"));
    expect(first.prompt).toContain("only this ticket's id and oneSession: true");
    expect(first.prompt).not.toContain("hand this to one task");
    // Both can edit files.
    for (const r of [first, second]) for (const tool of ["Edit", "Write", "NotebookEdit"]) expect(disallowed(r.args)).not.toContain(tool);
    // Same Claude session, same folder.
    expect(second.args).toContain("--resume");
    expect(sessionOf(second.args)).toBe(sessionOf(first.args));
    expect(sessionOf(second.args)).toBe(done.sessionId);
    expect(second.cwd).toBe(first.cwd);
    // Both runs keep the board's model and effort.
    expect(flag(first.args, "--model")).toBe("sonnet");
    expect(flag(second.args, "--model")).toBe(flag(first.args, "--model"));
    expect(flag(first.args, "--effort")).toBe("high");
    expect(flag(second.args, "--effort")).toBe(flag(first.args, "--effort"));
    // The full plain first-run prompt plus the one-session line, though the session already existed.
    expect(second.prompt).toContain(LINE);
    hasSplitRule(second.prompt);
    expect(second.prompt).not.toContain("This ticket is a main ticket");

    expect(done).toMatchObject({ main: false, outcome: "done" });
    const m = meta(t.id);
    expect(m.main).toBeFalsy();
    expect(m.oneSessionStart ?? null).toBeNull();
    expect(m.oneSessionAsked ?? null).toBeNull();
    expect(m.plan ?? null).toBeNull();
    expect(notes(t.id)).toContain(NOTE);
    expect(readFileSync(join(second.cwd, "small.txt"), "utf8")).toBe("done\n");
  }, 90_000);

  test("Planning path: starting the work with oneSession switches it before the first work run", async () => {
    const tag = s.set("plan", [{ summary: "One session proposed." }, { summary: "Done in one session." }]);
    const t = await create("Planned change", `Build and check it. ${tag}`, "planning");
    expect(t.main).toBe(true);
    await settled(d, SLUG, t.id, () => s.runs("plan").length === 1);
    const [planning] = s.runs("plan");
    expect(flag(planning.args, "--append-system-prompt")).toContain("Default to one session");
    hasSplitRule(flag(planning.args, "--append-system-prompt"));
    expect(flag(planning.args, "--append-system-prompt")).toContain("do you want parts of the work to run at the same time");
    expect(planning.prompt).toContain("`propose_ticket` with oneSession: true");
    expect(planning.prompt).toContain("When the plan has parts you want to run at the same time, it is split work: omit oneSession");
    expect(planning.prompt).toContain("omit oneSession");
    expect(planning.prompt).not.toContain("only this ticket's id and oneSession: true");
    expect(meta(t.id).main).toBe(true);
    const r = await d.api("PATCH", `${T}/${t.id}`, { status: "ready", oneSession: true });
    expect(r.status).toBe(200);
    expect(r.data.main).toBe(false);
    const v = await settled(d, SLUG, t.id, (x) => x.status === "review" && s.runs("plan").length === 2);
    expect(v.main).toBe(false);
    const [, run] = s.runs("plan");
    for (const tool of ["Edit", "Write", "NotebookEdit"]) expect(disallowed(run.args)).not.toContain(tool);
    expect(run.prompt).toContain(LINE);
    hasSplitRule(run.prompt);
    expect(notes(t.id)).toContain(NOTE);
    expect(meta(t.id).oneSessionStart ?? null).toBeNull();
  }, 60_000);

  test("a Planning chat can switch an eligible main ticket when its reply ends", async () => {
    const tag = s.set("talk", [{ calls: [oneSession], summary: "One session." }, { summary: "Finished." }]);
    const t = await create("Planned small job", `Tiny. ${tag}`, "planning");
    const v = await settled(d, SLUG, t.id, (x) => x.status === "review" && s.runs("talk").length === 2);
    expect(s.out("talk")[0]).toMatchObject({ status: 200, data: { oneSession: "requested", main: true } });
    expect(v.main).toBe(false);
    const [chat, work] = s.runs("talk");
    expect(sessionOf(work.args)).toBe(sessionOf(chat.args));
    expect(work.prompt).toContain(LINE);
    expect(meta(t.id).oneSessionAsked ?? null).toBeNull();
  }, 60_000);

  test("a later Backlog move cancels a pending switch even when the run finishes successfully", async () => {
    const move = { method: "PATCH", path: `${T}/{ticket}`, body: { status: "backlog" } };
    const tag = s.set("move", [{ calls: [oneSession, move], summary: "Parked." }]);
    const t = await create("Park this job", `Tiny. ${tag}`, "ready");
    const v = await settled(d, SLUG, t.id, (x) => x.status === "backlog");
    expect(s.out("move").map((r) => r.status)).toEqual([200, 200]);
    expect(v.main).toBe(true);
    expect(meta(t.id).oneSessionAsked ?? null).toBeNull();
    expect(s.runs("move")).toHaveLength(1);
  }, 60_000);

  test("a main ticket with a task is refused on both paths and stays a main ticket", async () => {
    const tag = s.set("big", [{ calls: [oneSession], summary: "It already has tasks, so it stays a main ticket." }]);
    const main = await create("Bigger job", `Many parts. ${tag}`, "backlog");
    const task = await create("A task", "Part one.", "backlog", { partOf: main.id });
    expect(task).toMatchObject({ partOf: main.id });

    // The user's start with oneSession: refused (a chat note says why), the work starts as a main ticket.
    const r = await d.api("PATCH", `${T}/${main.id}`, { status: "ready", oneSession: true });
    expect(r.status).toBe(200);
    await settled(d, SLUG, main.id, () => s.runs("big").length === 1, 45_000);
    expect(notes(main.id).some((n: string) => n.startsWith("Couldn't run it as one session:") && n.includes("already has tickets in its family"))).toBe(true);

    // Its own run's request: refused with the reason; no switch at the end.
    const out = s.out("big");
    expect(out[0].status).toBe(409);
    expect(JSON.stringify(out[0].data)).toContain("already has tickets in its family");
    const [run] = s.runs("big");
    expect(flag(run.args, "--append-system-prompt")).not.toContain("Default to one session");
    expect(run.prompt).not.toContain("oneSession: true");
    // A main ticket's own run has its edit tools too (it's advised to give code to its tasks).
    for (const tool of ["Edit", "Write", "NotebookEdit"]) expect(disallowed(run.args)).not.toContain(tool);
    await Bun.sleep(500);
    expect((await view(d, SLUG, main.id)).main).toBe(true);
    expect(meta(main.id).main).toBe(true);
    expect(notes(main.id)).not.toContain(NOTE);
    expect(s.runs("big")).toHaveLength(1);
  }, 90_000);

  test("a tool ticket's own run gets 409; another ticket's run or a huddle gets 403", async () => {
    const other = await create("Another main ticket", "Not started.", "backlog");
    const otherPatch = { method: "PATCH", path: `${T}/${other.id}`, body: { oneSession: true } };
    const toolTag = s.set("toolos", [{ calls: [oneSession, otherPatch], summary: "Tried." }]);
    const makerTag = s.set("maker", [{ calls: [{ method: "POST", path: T, body: { title: "Build it", body: `## Objective\nBuild. ${toolTag}`, kind: "build" } }], summary: "Started a task." }]);
    const main = await create("Feature with a task", `Plan it. ${makerTag}`, "ready");
    await until(() => s.out("maker").length === 1, 45_000, "the main run's create call");
    expect(s.out("maker")[0]).toMatchObject({ status: 201, data: { tool: true, kind: "build" } });
    await until(() => s.out("toolos").length === 2, 60_000, "the tool run's calls");
    const [own, another] = s.out("toolos");
    expect(own.status).toBe(409);
    expect(JSON.stringify(own.data)).toContain("not a main ticket");
    expect(another.status).toBe(400);
    // A huddle participant, with or without a run header.
    const huddle = { "x-ckanban-huddle-agent": "qa" };
    expect((await d.api("PATCH", `${T}/${other.id}`, { oneSession: true }, huddle)).status).toBe(403);
    expect((await d.api("PATCH", `${T}/${main.id}`, { oneSession: true }, { ...huddle, "x-ckanban-run": `${SLUG}/${main.id}` })).status).toBe(403);
    expect(meta(other.id).main).toBe(true);
    expect(meta(other.id).oneSessionAsked ?? null).toBeNull();
    expect(notes(other.id)).not.toContain(NOTE);
  }, 120_000);
});
