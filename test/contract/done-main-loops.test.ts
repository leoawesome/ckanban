// Outside-in contract: a main ticket parked in Done that hosts a schedule and an automation (partOf) stays in Done
// while their tasks end well, still starts their tasks (Backlog-waiting ones too, once started), moves to Review with
// `wokeFromDone` when a task ends needing the user, and goes back to Done once nothing waits on the user; a main
// ticket that was in Review stays there. See contracts/api.md ("Work the board starts by itself") and
// data-files.md (`wokeFromDone`). Runs use the fake Claude's per-ticket scripts (FAKE_SCRIPT_DIR).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";
import { Scripts, scriptDir, settled, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "desk";
const P = `/api/profiles/${SLUG}`;
const SCRIPT = "#!/bin/bash\ncat items.jsonl\n";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-donemain-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir }, before: ({ home }) => writeRemoteJson(home, true) });
  expect((await d.api("POST", "/api/profiles", { name: "Desk", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const asUser = (method: string, path: string, body?: unknown) => phone(d, method, path, body);
const tickets = async () => (await d.api("GET", `${P}/tickets`)).data as any[];
const notes = (id: string) => readJsonl(join(d.home, "profiles", SLUG, "tickets", id, "comments.jsonl")).map((c) => c.text as string);
const items = (...list: { id: string; title: string }[]) => writeFileSync(join(d.project, "items.jsonl"), list.map((i) => JSON.stringify(i)).join("\n") + "\n");
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A main ticket parked in Done; its own runs (wakes too, whose prompt doesn't carry its body) follow script `name`. */
async function doneMain(title: string, name: string, steps: any[] = []) {
  const m = (await d.api("POST", `${P}/tickets`, { title, body: s.set(name, steps), main: true })).data;
  writeFileSync(join(s.dir, `${SLUG}--${m.id}.name`), name);
  expect((await d.api("PATCH", `${P}/tickets/${m.id}`, { status: "done" })).status).toBe(200);
  return m;
}

/** Fires schedule `sid` now and returns its task. */
async function fire(sid: string) {
  const before = new Set((await tickets()).map((t) => t.id));
  expect((await d.api("POST", `${P}/schedules/${sid}/run`, {})).status).toBeLessThan(300);
  return until(async () => (await tickets()).find((t) => t.scheduleId === sid && !before.has(t.id)), 20_000, "the schedule's task");
}

/** An automation of the feature `partOf`, primed (its first check noted what is there). */
async function automation(name: string, partOf: string, autoStart: boolean, instructions: string) {
  items({ id: `${name}-old`, title: "Old" });
  const l = (await asUser("POST", `${P}/loops`, { name, script: SCRIPT, everyMinutes: 60, partOf, autoStart, instructions })).data;
  await until(async () => (await d.api("GET", `${P}/loops`)).data.find((x: any) => x.id === l.id && x.lastCheckedAt), 20_000, "the first check");
  return l;
}

describe("a main ticket parked in Done", () => {
  test("stays in Done while a schedule task and an automation task both end well (a)", async () => {
    const main = await doneMain("Desk", "desk-main");
    const sched = (await d.api("POST", `${P}/schedules`, { name: "Morning", title: "Morning check", body: s.set("morning", [{ status: "done", summary: "All quiet." }]), cron: "0 9 * * 1", partOf: main.id })).data;
    const task = await fire(sched.id);
    expect(task).toMatchObject({ tool: true, parentId: main.id });
    await settled(d, SLUG, task.id, (t) => t.outcome === "done");

    const l = await automation("Watcher", main.id, true, `${s.set("watch-ok", [{ status: "done", summary: "Replied." }])} {{title}}`);
    items({ id: "Watcher-old", title: "Old" }, { id: "n1", title: "New message" });
    const checked = await asUser("POST", `${P}/loops/${l.id}/check`, {});
    const made = checked.data.lastItems.find((i: any) => i.id === "n1");
    await settled(d, SLUG, made.ticketId, (t) => t.outcome === "done");

    await pause(1500);
    const t = await view(d, SLUG, main.id);
    expect(t.status).toBe("done");
    expect(t.wokeFromDone ?? null).toBeNull();
    expect(notes(main.id).filter((n) => n.startsWith("Back to Review"))).toEqual([]);
  }, 90_000);

  test("shows a Backlog-waiting automation task in Review, then goes back to Done once it is started (b)", async () => {
    const main = await doneMain("Desk B", "desk-b");
    const l = await automation("Waiting", main.id, false, `${s.set("wait-ok", [{ status: "done", summary: "Done." }])} {{title}}`);
    items({ id: "Waiting-old", title: "Old" }, { id: "w1", title: "Waits" });
    const checked = await asUser("POST", `${P}/loops/${l.id}/check`, {});
    const id = checked.data.lastItems.find((i: any) => i.id === "w1").ticketId;
    expect(await view(d, SLUG, id)).toMatchObject({ status: "backlog", waitsForStart: true });
    // The task waits for the user, so the main ticket shows it in Review (and the helper lists it for the user).
    const woken = await view(d, SLUG, main.id);
    expect(woken.status).toBe("review");
    expect(woken.wokeFromDone).toBeTruthy();
    expect(notes(main.id)).toContain('Back to Review: the automation "Waiting" added a task that waits for you to start it.');
    await pause(1000);
    expect((await view(d, SLUG, main.id)).status).toBe("review");
    expect((await d.api("PATCH", `${P}/tickets/${id}`, { status: "ready" })).status).toBe(200);
    const done = await settled(d, SLUG, id, (t) => t.outcome === "done");
    expect(done.runCount).toBe(1);
    // Started, it no longer waits on the user: the main ticket goes back to Done.
    const back = await until(async () => {
      const m = await view(d, SLUG, main.id);
      return m.status === "done" ? m : null;
    }, 20_000, "the main ticket to go back to Done");
    expect(back.wokeFromDone ?? null).toBeNull();
  }, 90_000);

  test("goes to Review naming a task that asks, then back to Done once it is dealt with (c, d)", async () => {
    const main = await doneMain("Desk C", "desk-c", [{ status: "done", summary: "Asked you which reply to send." }, { status: "done", summary: "Sent." }]);
    const sched = (await d.api("POST", `${P}/schedules`, { name: "Desk check", title: "WhatsApp desk: 3 unread", body: s.set("asks", [{ status: "questions", summary: "Which reply?" }]), cron: "0 9 * * 1", partOf: main.id })).data;
    const task = await fire(sched.id);
    await settled(d, SLUG, task.id, (t) => t.outcome === "needs_input");
    await until(async () => {
      const m = await view(d, SLUG, main.id);
      return m.status === "review" && m.wokeFromDone ? m : null;
    }, 20_000, "the main ticket to move to Review");
    expect(notes(main.id)).toContain('Back to Review: the run "WhatsApp desk: 3 unread" needs you.');
    // Its wake ran; the task still asks, so it stays in Review and the card names the task.
    const woken = await until(async () => {
      const m = await view(d, SLUG, main.id);
      return m.runEndedAt && !m.running && m.attention ? m : null;
    }, 20_000, "the main ticket's wake to end");
    await pause(1000);
    const card = await view(d, SLUG, main.id);
    expect(woken.status).toBe("review");
    expect(card.status).toBe("review");
    expect(card.wokeFromDone).toBeTruthy();
    expect(card.attention.label).toContain("WhatsApp desk: 3 unread");
    // The helper lists the woken main ticket as waiting on the user (how the user is told).
    await until(() => {
      const w = existsSync(join(d.home, "waits.json")) ? JSON.parse(readFileSync(join(d.home, "waits.json"), "utf8")) : { records: {} };
      return Object.values(w.records).some((r: any) => r.board === SLUG && r.ticketId === main.id && !r.closedAt) || null;
    }, 20_000, "a wait for the woken main ticket in waits.json");

    // The user answers in the main ticket's chat: it is theirs now and stays in Review after the reply.
    expect((await d.api("POST", `${P}/tickets/${main.id}/chat`, { text: "Send the short one." })).status).toBeLessThan(300);
    await settled(d, SLUG, main.id, (m) => m.outcome === "done");
    const kept = await view(d, SLUG, main.id);
    expect(kept.status).toBe("review");
    expect(kept.wokeFromDone ?? null).toBeNull();
  }, 120_000);

  test("goes back to Done when the woken main ends well and the task is dealt with (d)", async () => {
    const main = await doneMain("Desk D", "desk-d", [{ status: "done", summary: "Told the task what to do." }]);
    const sched = (await d.api("POST", `${P}/schedules`, { name: "Desk D check", title: "Desk D item", body: s.set("blocks", [{ status: "blocked", summary: "No access." }]), cron: "0 9 * * 1", partOf: main.id })).data;
    const task = await fire(sched.id);
    await settled(d, SLUG, task.id, (t) => t.outcome === "blocked");
    await until(async () => ((await view(d, SLUG, main.id)).status === "review" ? true : null), 20_000, "the main ticket to move to Review");
    // Its wake ends well, but the blocked task still waits: it stays in Review.
    await settled(d, SLUG, main.id, (m) => m.outcome === "done" && m.runEndedAt);
    await pause(1000);
    expect((await view(d, SLUG, main.id)).status).toBe("review");
    // The user deals with the task (moves it to Done): nothing is left, so the main ticket goes back to Done.
    expect((await d.api("PATCH", `${P}/tickets/${task.id}`, { status: "done" })).status).toBe(200);
    const back = await until(async () => {
      const m = await view(d, SLUG, main.id);
      return m.status === "done" ? m : null;
    }, 20_000, "the main ticket to go back to Done");
    expect(back.wokeFromDone ?? null).toBeNull();
    expect(notes(main.id).some((n) => n.startsWith("Back to Done:"))).toBe(true);
  }, 120_000);

  test("a main ticket in Review before the task asked stays in Review (d)", async () => {
    const main = (await d.api("POST", `${P}/tickets`, { title: "Desk E", body: s.set("desk-e", [{ status: "done", summary: "Ok." }]), main: true })).data;
    expect((await d.api("PATCH", `${P}/tickets/${main.id}`, { status: "review" })).status).toBe(200);
    const sched = (await d.api("POST", `${P}/schedules`, { name: "Desk E check", title: "Desk E item", body: s.set("e-asks", [{ status: "blocked", summary: "No access." }]), cron: "0 9 * * 1", partOf: main.id })).data;
    const task = await fire(sched.id);
    await settled(d, SLUG, task.id, (t) => t.outcome === "blocked");
    await settled(d, SLUG, main.id, (m) => m.runEndedAt);
    expect((await d.api("PATCH", `${P}/tickets/${task.id}`, { status: "done" })).status).toBe(200);
    await pause(1500);
    const m = await view(d, SLUG, main.id);
    expect(m.status).toBe("review");
    expect(m.wokeFromDone ?? null).toBeNull();
  }, 120_000);

  test("an ordinary test task's late problem brings it back and wakes its AI; a late pass doesn't (e)", async () => {
    const late = async (name: string, verdict: "problem" | "passed") => {
      const main = (await d.api("POST", `${P}/tickets`, { title: `Page ${name}`, body: s.set(name, [{ status: "done", summary: "Read it." }]), main: true })).data;
      writeFileSync(join(s.dir, `${SLUG}--${main.id}.name`), name);
      expect((await d.api("PATCH", `${P}/tickets/${main.id}`, { status: "review" })).status).toBe(200);
      const gate = s.gate(`${name}-check`);
      const task = (await d.api("POST", `${P}/tickets`, { title: `Check ${name}`, body: s.set(`${name}-check`, [{ status: "done", summary: "Looked.", verdict, waitFile: gate.file }]) })).data;
      const file = join(d.home, "profiles", SLUG, "tickets", task.id, "ticket.md");
      writeFileSync(file, readFileSync(file, "utf8").replace(/^main: true\n/m, "").replace(/^title: /m, `tool: true\nkind: test\nparentId: ${main.id}\ntitle: `));
      await until(async () => (await view(d, SLUG, task.id)).parentId === main.id, 20_000, "the board to read the file");
      // Its plan starts the check.
      const started = await d.api("POST", `${P}/tickets/${main.id}/plan`, { action: "start" });
      expect(started.status, started.text).toBeLessThan(300);
      await until(async () => (await view(d, SLUG, task.id)).running, 20_000, "the check to start");
      // The user is done with it while the check still runs.
      expect((await d.api("PATCH", `${P}/tickets/${main.id}`, { status: "done" })).status).toBe(200);
      gate.release();
      await settled(d, SLUG, task.id, (t) => t.outcome === "done" && t.verdict === verdict);
      return main.id as string;
    };
    const bad = await late("late-bad", "problem");
    await until(() => notes(bad).includes('Back to Review: the run "Check late-bad" found a problem.'), 20_000, "the main ticket to come back");
    // Its AI reads the result; with nothing left it rests in Done again, and only then.
    await settled(d, SLUG, bad, (m) => m.outcome === "done" && m.runEndedAt);
    expect(s.runs("late-bad")).toHaveLength(1);
    expect(JSON.stringify(s.runs("late-bad")[0])).toContain("verdict problem");
    await until(async () => (await view(d, SLUG, bad)).status === "done", 20_000, "the main ticket to go back to Done");

    const good = await late("late-good", "passed");
    await pause(1500);
    expect((await view(d, SLUG, good)).status).toBe("done");
    expect(s.runs("late-good")).toHaveLength(0);
    expect(notes(good).filter((n) => n.startsWith("Back to"))).toEqual([]);
  }, 120_000);
});
