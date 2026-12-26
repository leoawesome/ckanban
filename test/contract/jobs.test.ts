// Outside-in contract: one-time jobs (create, change, cancel, run now, firing at their time, late firing) over HTTP,
// and profiles/<slug>/jobs/<id>.json. See contracts/api.md (Jobs) and contracts/data-files.md (one-time jobs).
//
// Firing at a set time: the daemon has no test clock, but CKANBAN_TICK_MS (api.md, "Work the board starts by itself")
// makes it look for due jobs every half second, so a job set 2 s ahead fires about then. A late job (due over 10 minutes ago) can't be made over HTTP
// (`at` must be in the future), so the test writes its file straight into the jobs folder, as an outside edit; the
// next check sees it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { notLive } from "./files";
import { startRoomDaemon as startDaemon } from "./huddle-bots";
import { Scripts, scriptDir } from "./runs";

let d: Daemon;
// Fake Claude scripts: a main ticket's run held open while the test acts as that run (tool tickets, deletes).
const scripts = new Scripts(scriptDir(mkdtempSync(join(tmpdir(), "ck-contract-jobs-"))));
const SLUG = "jobs";
const P = `/api/profiles/${SLUG}`;
const RUN = "x-ckanban-run";
const HUDDLE = "x-ckanban-huddle-agent";

beforeAll(async () => {
  d = await startDaemon({ env: { CKANBAN_TICK_MS: "500", FAKE_SCRIPT_DIR: scripts.dir } });
  expect((await d.api("POST", "/api/profiles", { name: "Jobs", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const jobFile = (id: string) => join(d.home, "profiles", SLUG, "jobs", `${id}.json`);
const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();
const getJob = async (id: string) => (await d.api("GET", `${P}/jobs/${id}`)).data;
const ticketJob = (title = "Do it", body = "Do the thing.") => ({ kind: "ticket", title, body });

/** A ticket's run on the fake Claude has started and ended. */
async function ranOnce(ticketId: string) {
  return until(async () => {
    const t = (await d.api("GET", `${P}/tickets/${ticketId}`)).data;
    return t?.sessionId && t.runEndedAt && !t.running ? t : null;
  }, 30_000, `ticket ${ticketId}'s run to end`);
}

describe("create, change, cancel", () => {
  test("a ticket job and a command job are saved as scheduled; GET one, list", async () => {
    const at = inAnHour();
    const created = await d.api("POST", `${P}/jobs`, { name: " Later ", at, action: { ...ticketJob(), mode: "interview" } });
    expect(created.status).toBe(201);
    const j = created.data;
    expect(j).toMatchObject({
      name: "Later", at, action: { kind: "ticket", title: "Do it", body: "Do the thing.", mode: "interview" },
      state: "scheduled", sourceTicketId: null, firedAt: null, result: null,
    });
    expect(j.id).toMatch(/^[0-9a-z]{8}$/);
    expect(j.when).toMatch(/\(in (60 minutes|1 hour)\)$/);
    // The file: the job without the view's `when`, in the documented key order.
    const saved = JSON.parse(readFileSync(jobFile(j.id), "utf8"));
    expect(Object.keys(saved)).toEqual(["id", "name", "at", "action", "state", "sourceTicketId", "createdAt", "updatedAt", "firedAt", "result"]);
    expect(readFileSync(jobFile(j.id), "utf8")).toBe(`${JSON.stringify(saved, null, 2)}\n`);

    const cmd = (await d.api("POST", `${P}/jobs`, { name: "Cmd", at, action: { kind: "command", command: " echo hi ", timeoutSec: 30.4, ifLate: "run" } })).data;
    expect(cmd.action).toEqual({ kind: "command", command: "echo hi", timeoutSec: 30, ifLate: "run" });
    // ifLate "skip" is the default and is not written.
    const skip = (await d.api("POST", `${P}/jobs`, { name: "Cmd2", at, action: { kind: "command", command: "true", ifLate: "skip" } })).data;
    expect(skip.action).toEqual({ kind: "command", command: "true" });

    expect(await getJob(j.id)).toMatchObject({ id: j.id, name: "Later", state: "scheduled" });
    const list = await d.api("GET", `${P}/jobs`);
    expect(list.status).toBe(200);
    expect(list.data.map((x: any) => x.id)).toEqual(expect.arrayContaining([j.id, cmd.id, skip.id]));
    expect(list.data.every((x: any) => typeof x.when === "string")).toBe(true);
    // A local time without a zone is this computer's time.
    const local = (await d.api("POST", `${P}/jobs`, { name: "Local", at: "2099-01-02 09:30", action: ticketJob() })).data;
    expect(local.at).toBe(new Date(2099, 0, 2, 9, 30).toISOString());
  });

  test("validation errors", async () => {
    const at = inAnHour();
    const err = async (body: unknown, status = 400) => {
      const r = await d.api("POST", `${P}/jobs`, body);
      expect(r.status).toBe(status);
      return r.data.error as string;
    };
    expect(await err({ at, action: ticketJob() })).toBe("name is required");
    expect(await err({ name: "x", at: "tomorrow", action: ticketJob() })).toStartWith("at must be a date and time like");
    expect(await err({ name: "x", at: "2026-02-31 10:00", action: ticketJob() })).toStartWith("at must be a date and time like");
    expect(await err({ name: "x", at: "2020-01-01 10:00", action: ticketJob() })).toEndWith("is in the past: pick a time from now on");
    expect(await err({ name: "x", at })).toStartWith("action is required");
    expect(await err({ name: "x", at, action: { kind: "email" } })).toBe('action.kind must be "ticket", "command" or "reminder"');
    expect(await err({ name: "x", at, action: { kind: "ticket", body: "b" } })).toBe("a ticket job needs a title");
    expect(await err({ name: "x", at, action: { kind: "ticket", title: "t", body: "  " } })).toStartWith("a ticket job needs a body");
    expect(await err({ name: "x", at, action: { kind: "command", command: " " } })).toBe("a command job needs a command");
    expect(await err({ name: "x", at, action: { kind: "command", command: "true", ifLate: "later" } })).toBe('ifLate must be "skip" (default) or "run"');
    expect(await err({ name: "x", at, action: { kind: "command", command: "true", timeoutSec: 0 } })).toBe("timeoutSec must be between 1 and 86400");
    expect((await d.api("POST", "/api/profiles/nope/jobs", { name: "x", at, action: ticketJob() })).status).toBe(404);
    expect((await d.api("GET", `${P}/jobs/zzzzzzzz`)).status).toBe(404);
    expect((await d.api("GET", `${P}/jobs/zzzzzzzz`)).data.error).toBe("job zzzzzzzz not found");
  });

  test("change: name, time, a whole new action; an incomplete action is refused", async () => {
    const j = (await d.api("POST", `${P}/jobs`, { name: "Edit me", at: inAnHour(), action: ticketJob() })).data;
    const at = new Date(Date.now() + 7_200_000).toISOString();
    const changed = await d.api("PATCH", `${P}/jobs/${j.id}`, { name: "Edited", at, action: { kind: "command", command: "echo changed" } });
    expect(changed.status).toBe(200);
    expect(changed.data).toMatchObject({ name: "Edited", at, action: { kind: "command", command: "echo changed" }, state: "scheduled" });
    // The user's change: no changedBy.
    expect(changed.data.changedBy).toBeUndefined();
    expect(JSON.parse(readFileSync(jobFile(j.id), "utf8"))).toMatchObject({ name: "Edited", at });

    const partial = await d.api("PATCH", `${P}/jobs/${j.id}`, { action: { kind: "ticket", title: "only a title" } });
    expect(partial.status).toBe(400);
    expect(partial.data.error).toBe("a ticket job needs a body: the prompt the new ticket's run gets: send the whole action (kind and all its fields), not only the part you change");
    expect((await d.api("PATCH", `${P}/jobs/${j.id}`, { name: " " })).data.error).toBe("name can't be empty");
    expect((await d.api("PATCH", `${P}/jobs/${j.id}`, { at: "2020-01-01 10:00" })).status).toBe(400);
  });

  test("cancel; a cancelled job can't be changed, cancelled or run again (409)", async () => {
    const j = (await d.api("POST", `${P}/jobs`, { name: "Cancel me", at: inAnHour(), action: ticketJob() })).data;
    const c = await d.api("POST", `${P}/jobs/${j.id}/cancel`, {});
    expect(c.status).toBe(200);
    expect(c.data).toMatchObject({ id: j.id, state: "cancelled", firedAt: null });
    expect(JSON.parse(readFileSync(jobFile(j.id), "utf8")).state).toBe("cancelled");
    for (const [m, path, body] of [["PATCH", "", { name: "x" }], ["POST", "/cancel", {}], ["POST", "/run", {}]] as const) {
      const r = await d.api(m, `${P}/jobs/${j.id}${path}`, body);
      expect(r.status).toBe(409);
      expect(r.data.error).toBe(`job ${j.id} is cancelled: only a scheduled job can be changed`);
    }
    // Finished jobs still show in the list (the recent ones).
    expect((await d.api("GET", `${P}/jobs`)).data.find((x: any) => x.id === j.id)?.state).toBe("cancelled");
  });

  test("a board run's changes are credited to its ticket; huddle helpers and unknown tickets are refused", async () => {
    const src = (await d.api("POST", `${P}/tickets`, { title: "Source", body: "s" })).data;
    const h = { [RUN]: `${SLUG}/${src.id}` };
    const j = (await d.api("POST", `${P}/jobs`, { name: "From a run", at: inAnHour(), action: ticketJob() }, h)).data;
    expect(j.sourceTicketId).toBe(src.id);
    const ch = (await d.api("PATCH", `${P}/jobs/${j.id}`, { name: "Changed by run" }, h)).data;
    expect(ch.changedBy).toMatchObject({ ticketId: src.id, action: "changed" });
    expect(typeof ch.changedBy.at).toBe("string");
    // ?ticketId= lists only that ticket's jobs.
    const mine = (await d.api("GET", `${P}/jobs?ticketId=${src.id}`)).data;
    expect(mine.map((x: any) => x.id)).toEqual([j.id]);
    // The user's next change drops changedBy.
    expect((await d.api("PATCH", `${P}/jobs/${j.id}`, { name: "Mine" })).data.changedBy).toBeUndefined();
    const cancelled = (await d.api("POST", `${P}/jobs/${j.id}/cancel`, {}, h)).data;
    expect(cancelled.changedBy).toMatchObject({ ticketId: src.id, action: "cancelled" });

    const huddle = await d.api("POST", `${P}/jobs`, { name: "x", at: inAnHour(), action: ticketJob() }, { [HUDDLE]: "1", ...h });
    expect(huddle.status).toBe(403);
    expect(huddle.data.error).toBe(notLive(src.id));
    const gone = await d.api("POST", `${P}/jobs`, { name: "x", at: inAnHour(), action: ticketJob() }, { [RUN]: `${SLUG}/t_gone` });
    expect(gone.status).toBe(404);
    expect(gone.data.error).toBe("ticket t_gone not found");
  });
});

describe("run now", () => {
  test("a ticket job makes a ticket that runs on the fake Claude", async () => {
    const j = (await d.api("POST", `${P}/jobs`, { name: "Now", at: inAnHour(), action: ticketJob("Made by a job", "Job body.") })).data;
    const r = await d.api("POST", `${P}/jobs/${j.id}/run`, {});
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ id: j.id, state: "done" });
    expect(typeof r.data.firedAt).toBe("string");
    const tid = r.data.result.ticketId as string;
    expect(tid).toMatch(/^t_/);
    const t = await ranOnce(tid);
    // Started by the user ahead of time: no "late" or chain lines before the prompt.
    expect(t).toMatchObject({ title: "Made by a job", body: "Job body.", jobId: j.id });
  }, 40_000);

  test("a command job runs in the board folder with its env; a failing one is failed with its output", async () => {
    const ok = (await d.api("POST", `${P}/jobs`, { name: "Echo", at: inAnHour(), action: { kind: "command", command: 'echo "$CKANBAN_BOARD $CKANBAN_JOB $(basename "$PWD")"' } })).data;
    const started = await d.api("POST", `${P}/jobs/${ok.id}/run`, {});
    expect(started.status).toBe(200);
    // Answered once it started; the command may still be running.
    expect(["running", "done"]).toContain(started.data.state);
    const done = await until(async () => { const x = await getJob(ok.id); return x.state === "done" ? x : null; }, 15_000, "the command job");
    expect(done.result).toMatchObject({ exitCode: 0, timedOut: false, output: `${SLUG} ${ok.id} project\n` });
    expect(typeof done.result.durationMs).toBe("number");

    const bad = (await d.api("POST", `${P}/jobs`, { name: "Fails", at: inAnHour(), action: { kind: "command", command: "echo oops; exit 3" } })).data;
    await d.api("POST", `${P}/jobs/${bad.id}/run`, {});
    const failed = await until(async () => { const x = await getJob(bad.id); return x.state === "failed" ? x : null; }, 15_000, "the failing job");
    expect(failed.result).toMatchObject({ exitCode: 3, output: "oops\n", timedOut: false, message: "exited with code 3" });

    const slow = (await d.api("POST", `${P}/jobs`, { name: "Slow", at: inAnHour(), action: { kind: "command", command: "sleep 30", timeoutSec: 1 } })).data;
    await d.api("POST", `${P}/jobs/${slow.id}/run`, {});
    const stopped = await until(async () => { const x = await getJob(slow.id); return x.state === "failed" ? x : null; }, 15_000, "the slow job to be stopped");
    expect(stopped.result).toMatchObject({ exitCode: null, timedOut: true, message: "stopped after 1 s (time limit)" });
  }, 40_000);
});

describe("firing at their time", () => {
  test("a job due in 2 s fires on the next check; late jobs: a ticket job still runs, a command job is skipped", async () => {
    const at = new Date(Date.now() + 2_000).toISOString();
    const soon = (await d.api("POST", `${P}/jobs`, { name: "Soon", at, action: ticketJob("Due soon", "Soon body.") })).data;
    const soonCmd = (await d.api("POST", `${P}/jobs`, { name: "Soon cmd", at, action: { kind: "command", command: "echo fired" } })).data;

    // Due 20 minutes ago (written as an outside edit; see the top of this file).
    const due = new Date(Date.now() - 20 * 60_000).toISOString();
    const now = new Date().toISOString();
    const seed = (id: string, name: string, action: unknown) => writeFileSync(jobFile(id), `${JSON.stringify({
      id, name, at: due, action, state: "scheduled", sourceTicketId: null, createdAt: now, updatedAt: now, firedAt: null, result: null,
    }, null, 2)}\n`);
    seed("late0tkt", "Late ticket", { kind: "ticket", title: "Late one", body: "Late body.", mode: "auto" });
    seed("late0cmd", "Late cmd", { kind: "command", command: "echo should-not-run" });
    seed("late0run", "Late cmd run", { kind: "command", command: "echo ran-late", ifLate: "run" });

    const ids = [soon.id, soonCmd.id, "late0tkt", "late0cmd", "late0run"];
    const jobs = await until(async () => {
      const all = await Promise.all(ids.map(getJob));
      return all.every((j) => j.state === "done" || j.state === "skipped" || j.state === "failed") ? all : null;
    }, 20_000, "every job to fire");
    const [s, sc, lt, lc, lr] = jobs;

    expect(s).toMatchObject({ state: "done" });
    // At its time, not before, and within a few looks of the timer.
    expect(Date.parse(s.firedAt)).toBeGreaterThanOrEqual(Date.parse(at));
    expect(Date.parse(s.firedAt) - Date.parse(at)).toBeLessThan(5_000);
    const st = await ranOnce(s.result.ticketId);
    expect(st).toMatchObject({ title: "Due soon", body: "Soon body.", jobId: soon.id });
    expect(sc).toMatchObject({ state: "done", result: { exitCode: 0, output: "fired\n" } });

    // Late ticket job: it runs, and its prompt starts with why it is late.
    expect(lt.state).toBe("done");
    const ltt = await ranOnce(lt.result.ticketId);
    expect(ltt.body).toMatch(/^This was due .+ but is running .+ because the computer was off\. Decide if it still makes sense: do it, adapt it, or stop and say why\.\n\nLate body\.$/);
    // Late command job: skipped unless ifLate is "run".
    expect(lc).toMatchObject({ state: "skipped", firedAt: null });
    expect(lc.result.message).toMatch(/^skipped: the computer was off at \w{3} \d{1,2} \w{3} \d{2}:\d{2}$/);
    expect(lr).toMatchObject({ state: "done", result: { exitCode: 0, output: "ran-late\n" } });
    expect(JSON.parse(readFileSync(jobFile("late0cmd"), "utf8")).state).toBe("skipped");
  }, 60_000);
});

// Deleting a ticket never cancels the jobs it scheduled by itself: they stay scheduled and run at their time. Only a
// delete that sends cancelJobs cancels them (contracts/api.md, "DELETE and waiting jobs").
describe("deleting the ticket that scheduled a job", () => {
  const newTicket = async (title: string, extra: object = {}) => (await d.api("POST", `${P}/tickets`, { title, body: "b", ...extra })).data;
  const jobOf = async (src: string, name: string, at = inAnHour(), action: object = ticketJob()) =>
    (await d.api("POST", `${P}/jobs`, { name, at, action }, { [RUN]: `${SLUG}/${src}` })).data;
  const waiting = async (ids: string[]) => (await d.api("GET", `${P}/jobs?scheduledBy=${ids.join(",")}`)).data as any[];

  test("a plain delete keeps the waiting job; it fires at its time and says its ticket was deleted", async () => {
    const src = await newTicket("Post scheduler");
    const at = new Date(Date.now() + 3_000).toISOString();
    const j = await jobOf(src.id, "Publish post", at, ticketJob("Publish the post", "Post it."));
    expect(j).toMatchObject({ sourceTicketId: src.id, sourceTicketTitle: "Post scheduler" });
    expect(JSON.parse(readFileSync(jobFile(j.id), "utf8")).sourceTicketTitle).toBe("Post scheduler");
    expect((await waiting([src.id])).map((x) => x.id)).toEqual([j.id]);

    expect((await d.api("DELETE", `${P}/tickets/${src.id}`)).status).toBe(204);
    const after = await getJob(j.id);
    expect(after).toMatchObject({ state: "scheduled", sourceTicketId: src.id, sourceTicketTitle: "Post scheduler", sourceGone: true, result: null });

    const fired = await until(async () => { const x = await getJob(j.id); return x.state === "done" ? x : null; }, 20_000, "the job to fire");
    const made = await ranOnce(fired.result.ticketId);
    expect(made.title).toBe("Publish the post");
    expect(made.body).toContain(`Scheduled by ticket ${src.id} ("Post scheduler", deleted since; there is no ticket to go back to) as job 'Publish post'.`);
    expect(made.body).toEndWith("Post it.");
  }, 45_000);

  test("cancelJobs cancels the chosen waiting jobs with a clear reason, never another ticket's", async () => {
    const src = await newTicket("Launch posts");
    const other = await newTicket("Someone else");
    const a = await jobOf(src.id, "Post A");
    const b = await jobOf(src.id, "Post B");
    const theirs = await jobOf(other.id, "Their post");

    // An id that is no job refuses the whole delete: nothing is deleted or cancelled.
    const bad = await d.api("DELETE", `${P}/tickets/${src.id}`, { cancelJobs: [a.id, "nojob123"] });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toContain("there is no job nojob123 on board");
    expect((await d.api("GET", `${P}/tickets/${src.id}`)).status).toBe(200);
    expect((await getJob(a.id)).state).toBe("scheduled");
    expect((await d.api("DELETE", `${P}/tickets/${src.id}?cancelJobs=nope`)).status).toBe(400);
    expect((await d.api("GET", `${P}/tickets/${src.id}`)).status).toBe(200);

    // A list cancels only those; the rest stay.
    // A card's whole list over several tickets goes with each ticket's DELETE: another ticket's job in it is left alone.
    const r = await d.api("DELETE", `${P}/tickets/${src.id}`, { cancelJobs: [a.id, theirs.id] });
    expect(r.status).toBe(200);
    expect(r.data.cancelledJobs.map((x: any) => x.id)).toEqual([a.id]);
    const ca = await getJob(a.id);
    expect(ca).toMatchObject({ state: "cancelled", result: { message: 'cancelled because you chose to when deleting "Launch posts"' } });
    expect(ca.changedBy).toBeUndefined();
    expect((await getJob(b.id)).state).toBe("scheduled");
    expect((await getJob(theirs.id)).state).toBe("scheduled");
    // The same list on the other ticket's DELETE cancels its job; the one already cancelled is skipped.
    const r2 = await d.api("DELETE", `${P}/tickets/${other.id}`, { cancelJobs: [a.id, theirs.id] });
    expect(r2.status).toBe(200);
    expect(r2.data.cancelledJobs.map((x: any) => x.id)).toEqual([theirs.id]);
    expect((await getJob(theirs.id)).result.message).toBe('cancelled because you chose to when deleting "Someone else"');

    // true (or ?cancelJobs=all) cancels every waiting job the deleted ticket scheduled, and nothing else.
    const src2 = await newTicket("More posts");
    const c = await jobOf(src2.id, "Post C");
    const all = await d.api("DELETE", `${P}/tickets/${src2.id}?cancelJobs=all`);
    expect(all.status).toBe(200);
    expect(all.data.cancelledJobs.map((x: any) => [x.id, x.state])).toEqual([[c.id, "cancelled"]]);
    expect((await getJob(b.id)).state).toBe("scheduled");
  });

  test("no other delete cancels a job: many deletes in a row, a feature's delete, a move to another board", async () => {
    // A bulk delete is one DELETE per ticket.
    const many = await Promise.all(["Bulk 1", "Bulk 2"].map((t) => newTicket(t)));
    const bulkJobs = await Promise.all(many.map((t) => jobOf(t.id, `Job of ${t.title}`)));
    for (const t of many) expect((await d.api("DELETE", `${P}/tickets/${t.id}`)).status).toBe(204);

    // A feature: deleting the top ticket unlinks its members; their jobs and its own stay.
    const top = await newTicket("Doomed feature", { main: true });
    const member = await newTicket("Member", { partOf: top.id });
    const topJob = await jobOf(top.id, "Feature job");
    const memberJob = await jobOf(member.id, "Member job");
    expect((await waiting([top.id])).map((x) => x.id)).toEqual([topJob.id]);
    expect((await d.api("DELETE", `${P}/tickets/${top.id}`)).status).toBe(204);

    // Moving a Backlog ticket to another board removes it here.
    const twoDir = mkdtempSync(join(tmpdir(), "ckanban-jobs-two-"));
    expect((await d.api("POST", "/api/profiles", { name: "Jobs Two", path: twoDir })).status).toBe(201);
    const mover = await newTicket("Mover");
    const moverJob = await jobOf(mover.id, "Mover job");
    const moved = await d.api("POST", `${P}/tickets/${mover.id}/move`, { board: "jobs-two" });
    expect(moved.status).toBe(201);

    // Give a stray listener time to act, then check every one is still waiting.
    await Bun.sleep(1_000);
    for (const j of [...bulkJobs, topJob, memberJob, moverJob]) {
      const x = await getJob(j.id);
      expect([x.name, x.state]).toEqual([j.name, "scheduled"]);
    }
    expect((await getJob(topJob.id)).sourceGone).toBe(true);
    expect((await getJob(memberJob.id)).sourceGone).toBeUndefined();
  });

  // A main ticket whose run is working (held until `release`): only then may it act as that run.
  const liveMain = async (title: string, name: string) => {
    const gate = scripts.gate(name);
    const r = await d.api("POST", `${P}/tickets`, { title, body: `x ${scripts.set(name, [{ waitFile: gate.file }])}`, main: true, status: "ready", mode: "auto" });
    expect(r.status).toBe(201);
    await until(async () => (await d.api("GET", `${P}/tickets/${r.data.id}`)).data?.running, 20_000, `${title}'s run to start`);
    return { main: r.data, release: gate.release };
  };
  // A main ticket's run adds tool tickets to its family by creating them with its run header.
  const toolOf = async (mainId: string, title: string) => {
    const r = await d.api("POST", `${P}/tickets`, { title, body: "b" }, { [RUN]: `${SLUG}/${mainId}` });
    expect(r.status).toBe(201);
    expect(r.data).toMatchObject({ tool: true, parentId: mainId });
    return r.data;
  };

  test("a main ticket with tool tickets: a plain delete keeps all their jobs; cancelJobs cancels the chosen ones of the family", async () => {
    const { main, release } = await liveMain("Feature with tasks", "feat1");
    const ta = await toolOf(main.id, "Task A");
    const tb = await toolOf(main.id, "Task B");
    const jm = await jobOf(main.id, "Main post");
    const ja = await jobOf(ta.id, "Task A post");
    const jb = await jobOf(tb.id, "Task B post");
    // The main ticket's waiting jobs count its tool tickets', which its delete takes with it.
    expect((await waiting([main.id])).map((x) => x.id).sort()).toEqual([jm.id, ja.id, jb.id].sort());

    expect((await d.api("DELETE", `${P}/tickets/${main.id}`)).status).toBe(204);
    for (const t of [main, ta, tb]) expect((await d.api("GET", `${P}/tickets/${t.id}`)).status).toBe(404);
    for (const j of [jm, ja, jb]) expect(await getJob(j.id)).toMatchObject({ state: "scheduled", sourceGone: true });

    // A list: only those, each saying which ticket's delete chose it.
    release();
    const { main: main2, release: release2 } = await liveMain("Second feature", "feat2");
    const tc = await toolOf(main2.id, "Task C");
    const td = await toolOf(main2.id, "Task D");
    const jm2 = await jobOf(main2.id, "Main 2 post");
    const jc = await jobOf(tc.id, "Task C post");
    const jd = await jobOf(td.id, "Task D post");
    const r = await d.api("DELETE", `${P}/tickets/${main2.id}`, { cancelJobs: [jc.id, jm2.id] });
    expect(r.status).toBe(200);
    expect(r.data.cancelledJobs.map((x: any) => x.id).sort()).toEqual([jc.id, jm2.id].sort());
    expect((await getJob(jc.id)).result.message).toBe('cancelled because you chose to when deleting "Task C"');
    expect((await getJob(jm2.id)).result.message).toBe('cancelled because you chose to when deleting "Second feature"');
    expect((await getJob(jd.id)).state).toBe("scheduled");
    for (const t of [main2, tc, td]) expect((await d.api("GET", `${P}/tickets/${t.id}`)).status).toBe(404);

    // All: every waiting job of the main ticket and its tool tickets.
    release2();
    const { main: main3, release: release3 } = await liveMain("Third feature", "feat3");
    const te = await toolOf(main3.id, "Task E");
    const jm3 = await jobOf(main3.id, "Main 3 post");
    const je = await jobOf(te.id, "Task E post");
    release3();
    const all = await d.api("DELETE", `${P}/tickets/${main3.id}`, { cancelJobs: true });
    expect(all.status).toBe(200);
    expect(all.data.cancelledJobs.map((x: any) => [x.id, x.state]).sort()).toEqual([[jm3.id, "cancelled"], [je.id, "cancelled"]].sort());
    // The first feature's jobs are untouched.
    for (const j of [jm, ja, jb, jd]) expect((await getJob(j.id)).state).toBe("scheduled");
  }, 90_000);

  test("a main ticket's run deleting its own tool ticket: cancelJobs says its main ticket chose to; other runs are refused", async () => {
    const { main, release } = await liveMain("Feature that prunes", "prune");
    const keep = await toolOf(main.id, "Kept task");
    const drop = await toolOf(main.id, "Dropped task");
    const jk = await jobOf(keep.id, "Kept post");
    const jd = await jobOf(drop.id, "Dropped post");
    const mainRun = { [RUN]: `${SLUG}/${main.id}` };

    // Another ticket's run that ended may not delete it.
    const other = await newTicket("Bystander");
    expect((await d.api("DELETE", `${P}/tickets/${drop.id}`, { cancelJobs: true }, { [RUN]: `${SLUG}/${other.id}` })).status).toBe(403);
    expect((await getJob(jd.id)).state).toBe("scheduled");

    // `force`: a tool ticket that has started holds work, which an AI's first try only lists.
    const r = await d.api("DELETE", `${P}/tickets/${drop.id}`, { cancelJobs: true, force: true }, mainRun);
    expect(r.status).toBe(200);
    expect(r.data.cancelledJobs.map((x: any) => x.id)).toEqual([jd.id]);
    const c = await getJob(jd.id);
    expect(c).toMatchObject({ state: "cancelled", result: { message: 'cancelled because its main ticket chose to when deleting "Dropped task"' } });
    expect(c.changedBy).toMatchObject({ ticketId: main.id, action: "cancelled" });
    expect((await getJob(jk.id)).state).toBe("scheduled");
    expect((await d.api("GET", `${P}/tickets/${main.id}`)).status).toBe(200);

    // Without cancelJobs the main run's delete keeps the job.
    const jk2 = await jobOf(keep.id, "Kept post 2");
    expect((await d.api("DELETE", `${P}/tickets/${keep.id}`, { force: true }, mainRun)).status).toBeLessThan(300);
    for (const j of [jk, jk2]) expect(await getJob(j.id)).toMatchObject({ state: "scheduled", sourceGone: true });
    release();
  }, 45_000);

  test("cancelJobs in both the address and the body is refused and deletes nothing", async () => {
    const src = await newTicket("Twice asked");
    const j = await jobOf(src.id, "Twice post");
    const r = await d.api("DELETE", `${P}/tickets/${src.id}?cancelJobs=all`, { cancelJobs: [j.id] });
    expect(r.status).toBe(400);
    expect(r.data.error).toBe("cancelJobs is in both the address and the body: send it in one place");
    expect((await d.api("GET", `${P}/tickets/${src.id}`)).status).toBe(200);
    expect((await getJob(j.id)).state).toBe("scheduled");
  });

  test("a failing command job of a deleted ticket tells the user through the helper's send (saved with the messages)", async () => {
    const src = await newTicket("Command scheduler");
    const j = await jobOf(src.id, "Broken script", new Date(Date.now() + 2_000).toISOString(), { kind: "command", command: "exit 3" });
    expect((await d.api("DELETE", `${P}/tickets/${src.id}`)).status).toBe(204);
    await until(async () => (await getJob(j.id)).state === "failed", 20_000, "the command to fail");
    const messages = join(d.home, "messages.json");
    const m = await until(() => {
      if (!existsSync(messages)) return null;
      return (JSON.parse(readFileSync(messages, "utf8")).messages as any[]).find((x) => String(x.text).includes("Scheduled job 'Broken script' failed"));
    }, 10_000, "the failure message");
    expect(m.text).toContain('exited with code 3. It was scheduled by "Command scheduler", which has been deleted.');
  }, 40_000);

  test("a job that can't make its ticket tells the user, also one the user made", async () => {
    // Its board's folder is gone: the one way to fail that needs no broken teammates.
    const path = join(d.project, "gone");
    mkdirSync(path);
    expect((await d.api("POST", "/api/profiles", { name: "Gone", path })).status).toBe(201);
    const made = await d.api("POST", "/api/profiles/gone/jobs", { name: "Call Anna", at: inAnHour(), action: ticketJob() });
    expect(made.status).toBe(201);
    rmSync(path, { recursive: true });
    const run = await d.api("POST", `/api/profiles/gone/jobs/${made.data.id}/run`, {});
    expect(run.data).toMatchObject({ state: "failed", result: { message: `the board folder ${path} does not exist` } });
    const messages = join(d.home, "messages.json");
    const m = await until(() => {
      if (!existsSync(messages)) return null;
      return (JSON.parse(readFileSync(messages, "utf8")).messages as any[]).find((x) => String(x.text).includes("Scheduled job 'Call Anna' failed"));
    }, 10_000, "the failure message");
    expect(m.text).toContain(`the board folder ${path} does not exist. Its ticket was not made.`);
  }, 40_000);

  test("the chain guard counts a chain through a deleted ticket (chainDepth saved on each job)", async () => {
    const src = await newTicket("Chain start");
    const j1 = await jobOf(src.id, "Link 1");
    expect(JSON.parse(readFileSync(jobFile(j1.id), "utf8")).chainDepth).toBe(1);
    // Pretend this job is already the 10th link of a chain (an outside edit of a waiting job is seen at once).
    const file = JSON.parse(readFileSync(jobFile(j1.id), "utf8"));
    writeFileSync(jobFile(j1.id), `${JSON.stringify({ ...file, chainDepth: 10 }, null, 2)}\n`);
    const fired = (await d.api("POST", `${P}/jobs/${j1.id}/run`, {})).data;
    expect(fired.chainDepth).toBe(10);
    const made = fired.result.ticketId;
    await ranOnce(made);
    // The ticket before is gone, so walking the tickets back would count 1; the saved depth still stops the chain.
    expect((await d.api("DELETE", `${P}/tickets/${src.id}`)).status).toBe(204);
    const refused = await d.api("POST", `${P}/jobs`, { name: "Link 11", at: inAnHour(), action: ticketJob() }, { [RUN]: `${SLUG}/${made}` });
    expect(refused.status).toBe(409);
    expect(refused.data.error).toContain("is the end of a chain of 10 tickets");
    // A command job isn't a link (it makes no ticket); it is saved with its place all the same.
    const cmd = await jobOf(made, "Side command", inAnHour(), { kind: "command", command: "true" });
    expect(JSON.parse(readFileSync(jobFile(cmd.id), "utf8")).chainDepth).toBe(11);
  }, 45_000);
});
