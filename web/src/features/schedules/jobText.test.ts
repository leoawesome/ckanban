import { expect, test } from "bun:test";
import { type Job, commandResult, jobChip, jobDate, jobDoes, jobRan, jobState, jobInstant, jobOffset, jobRelative, jobsToShow, jobWhen, localInput, proposedCancel, upcoming } from "./jobText";

const NOW = new Date(2026, 9, 18, 22, 0).getTime(); // Sun 18 Oct 2026 22:00 local

type TestJob = Job & { id: string; action: Job["action"] & Record<string, unknown>; result: (Job["result"] & { ticketId?: string }) | null };

function job(id: string, over: Partial<TestJob> = {}): TestJob {
  const at = new Date(NOW + 3600_000).toISOString();
  return {
    id, name: `Job ${id}`, at, action: { kind: "ticket", title: "Post", body: "do it", mode: "auto" }, state: "scheduled",
    sourceTicketId: "t1", updatedAt: new Date(NOW).toISOString(), firedAt: null, result: null, ...over,
  };
}

test("jobWhen says the day, date, time and how far off it is", () => {
  const at = new Date(2026, 9, 20, 22, 0).toISOString();
  expect(jobDate(at)).toBe("Tue 20 Oct 22:00");
  expect(jobWhen(at, NOW)).toBe("Tue 20 Oct 22:00 · in 2 days");
  expect(jobRelative(new Date(NOW + 3 * 3600_000).toISOString(), NOW)).toBe("in 3 hours");
  expect(jobRelative(new Date(NOW - 60_000).toISOString(), NOW)).toBe("1 minute ago");
  expect(jobRelative(new Date(NOW).toISOString(), NOW)).toBe("now");
});

test("the chip counts the ticket's scheduled jobs and names the next one", () => {
  const jobs = [
    job("a", { at: new Date(NOW + 2 * 86400_000).toISOString() }),
    job("b", { name: "Post B", at: new Date(NOW + 3600_000).toISOString() }),
    job("c", { state: "done" }),
    job("d", { sourceTicketId: "t2" }),
  ];
  expect(jobChip(jobs, "t1", NOW)).toEqual({ label: "2 scheduled", title: "Next: Post B, Sun 18 Oct 23:00 · in 1 hour" });
  expect(jobChip(jobs, "t3", NOW)).toBeNull();
  expect(upcoming(jobs).map((j) => j.id)).toEqual(["b", "d", "a"]);
});

test("the Upcoming list keeps finished jobs for 7 days", () => {
  const old = new Date(NOW - 8 * 86400_000).toISOString();
  const recent = new Date(NOW - 86400_000).toISOString();
  const jobs = [
    job("open"),
    job("skip", { state: "skipped", updatedAt: recent }),
    job("run", { state: "running" }),
    job("done", { state: "done", updatedAt: recent, firedAt: recent }),
    job("stale", { state: "failed", updatedAt: old, firedAt: old }),
  ];
  const all = jobsToShow(jobs, null, NOW);
  expect(all.open.map((j) => j.id).sort()).toEqual(["open", "run"]);
  expect(all.over.map((j) => j.id).sort()).toEqual(["done", "skip"]);
});

test("a command's result reads as plain words", () => {
  const cmd = { kind: "command" as const, command: "./post.sh" };
  expect(commandResult(job("a", { action: cmd, state: "done", result: { exitCode: 0, durationMs: 2400 } }))).toBe("Finished OK in 2 s");
  expect(commandResult(job("b", { action: cmd, state: "failed", result: { exitCode: 2, durationMs: 120_000 } }))).toBe("Exit code 2 in 2 min");
  expect(commandResult(job("c", { action: cmd, state: "failed", result: { exitCode: null, timedOut: true, durationMs: 600_000 } }))).toBe("Stopped at its time limit in 10 min");
  expect(commandResult(job("d", { state: "done", result: { ticketId: "t9" } }))).toBeNull();
});

test("localInput gives a datetime-local value in this computer's time", () => {
  expect(localInput(new Date(2026, 0, 5, 7, 3).toISOString())).toBe("2026-01-05T07:03");
});

test("proposedCancel: ticked only when Claude named every waiting job", () => {
  const jobs = [{ id: "j1" }, { id: "j2" }];
  expect(proposedCancel(jobs, undefined)).toBe(false);
  expect(proposedCancel(jobs, true)).toBe(true);
  expect(proposedCancel(jobs, ["j1", "j2", "j9"])).toBe(true);
  expect(proposedCancel(jobs, ["j1"])).toBe(false);
  expect(proposedCancel([], true)).toBe(false);
});


test("device minutes round trip across midnight, fractional offsets and clock changes", () => {
  const zone = process.env.TZ;
  const original = "2030-01-01T01:00:00.000Z";
  try {
    process.env.TZ = "UTC";
    expect(jobInstant(original, "2030-01-01T10:30")).toBe("2030-01-01T10:30:00.000Z");
    for (const bad of ["", "invalid", "2030-02-30T10:00", "2030-01-01T24:00"]) {
      expect(jobInstant(original, bad)).toBeNull();
    }
    process.env.TZ = "Asia/Kathmandu";
    expect(jobOffset(original)).toBe("UTC+05:45");
    expect(jobInstant(original, "2030-01-01T00:15")).toBe("2029-12-31T18:30:00.000Z");
    process.env.TZ = "America/New_York";
    expect(jobInstant(original, "2030-03-10T02:30")).toBeNull();
    const overlap = "2030-11-03T01:30";
    expect(jobInstant(original, overlap)).toBe("2030-11-03T05:30:00.000Z");
    for (const hour of [5, 6]) {
      const exact = `2030-11-03T0${hour}:30:45.123Z`;
      expect(jobInstant(exact, overlap)).toBe(exact);
      expect(jobOffset(exact)).toBe(hour === 5 ? "UTC-04:00" : "UTC-05:00");
    }
  } finally {
    if (zone) process.env.TZ = zone;
    else delete process.env.TZ;
  }
});

test("a reminder: what it does, told, and told late", () => {
  const r = { name: "Call the printer", at: "2026-10-20T14:00:00.000Z", action: { kind: "reminder" as const, text: "Call the printer" }, chat: { bot: "aa", name: "Pip" },
    sourceTicketId: null, updatedAt: "2026-10-20T14:00:20.000Z", result: null };
  expect(jobDoes({ ...r, state: "scheduled", firedAt: null })).toBe("Reminds you in the chat with Pip");
  const told = { ...r, state: "done" as const, firedAt: "2026-10-20T14:00:20.000Z" };
  expect(jobState(told)).toBe("Told");
  expect(jobRan(told)).toBe(`Told ${jobDate(told.firedAt)}`);
  const late = { ...told, firedAt: "2026-10-21T01:00:00.000Z" };
  expect(jobRan(late)).toBe(`Told ${jobDate(late.firedAt)}, was due ${jobDate(r.at)}`);
  expect(jobRan({ ...r, state: "cancelled", firedAt: null })).toBe(`Was due ${jobDate(r.at)}`);
  expect(commandResult(told)).toBe(null);
});
