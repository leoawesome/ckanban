// Outside-in contract: a run's live plan (`set_plan`, POST .../run-plan, contracts/api.md). Only the ticket's own run
// or chat writes it; each call sends the whole list; steps not in the run's first list are marked `added`; the list
// stays when the run ends, and the next run's first call moves it to `runPlanHistory`. `GET .../family` rows carry it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startRoomDaemon as startDaemon } from "./huddle-bots";
import { type Mcp, startMcp } from "./mcp";
import { Scripts, scriptDir, settled } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "runplan";
const T = `/api/profiles/${SLUG}/tickets`;
const RUN = "x-ckanban-run";
/** A plan's steps without their times (startedAt, endedAt, toolsAt, tools), for the tests about the list itself. */
const bare = (items: Record<string, unknown>[]) =>
  items.map(({ startedAt: _s, endedAt: _e, toolsAt: _a, tools: _t, ...rest }) => rest);
const plan = (id: string) => `${T}/${id}/run-plan`;
const ticket = async (id: string) => (await d.api("GET", `${T}/${id}`)).data;
const newTicket = async (title: string, extra: Record<string, unknown> = {}): Promise<string> => {
  const r = await d.api("POST", T, { title, ...extra });
  expect(r.status).toBe(201);
  return r.data.id;
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-runplan-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  expect((await d.api("POST", "/api/profiles", { name: "Runplan", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

describe("run plan", () => {
  test("only the ticket's own run writes it, and bad lists are refused with an example", async () => {
    const a = await newTicket("Plan A");
    const b = await newTicket("Plan B");
    const items = [{ text: "Read the code", state: "doing" }];
    expect((await d.api("POST", plan(a), { items })).status).toBe(403);
    const other = await d.api("POST", plan(a), { items }, { [RUN]: `${SLUG}/${b}` });
    expect(other.status).toBe(403);
    expect(other.text).toContain("set_plan works only from the ticket's own run or chat");
    expect((await d.api("POST", plan(a), { items }, { [RUN]: `other/${a}` })).status).toBe(403);
    expect((await ticket(a)).runPlan ?? null).toBeNull();

    const own = { [RUN]: `${SLUG}/${a}` };
    for (const [body, words] of [
      [{}, "whole list"],
      [{ items: [] }, "empty"],
      [{ items: [{ text: "  " }] }, "empty text"],
      [{ items: [{ text: "x".repeat(121) }] }, "121 characters"],
      [{ items: [{ text: "a", state: "later" }] }, "use todo, doing, done or dropped"],
      [{ items: Array.from({ length: 21 }, (_, i) => ({ text: `s${i}` })) }, "21 steps"],
    ] as const) {
      const r = await d.api("POST", plan(a), body, own);
      expect(r.status).toBe(400);
      expect(r.text).toContain(words);
    }
    expect((await ticket(a)).runPlan ?? null).toBeNull();

    const ok = await d.api("POST", plan(a), { items: [{ text: "  Read the\n code ", state: "doing" }, { text: "Add it" }] }, own);
    expect(ok.status).toBe(200);
    expect(bare(ok.data.runPlan.items)).toEqual([{ text: "Read the code", state: "doing" }, { text: "Add it", state: "todo" }]);
    // A step turned doing gets its start time; a step to do gets none.
    expect(Date.parse(ok.data.runPlan.items[0].startedAt)).toBeGreaterThan(0);
    expect(ok.data.runPlan.items[1].startedAt).toBeUndefined();
    expect(ok.data.runPlan.runStartedAt).toBeNull();
    expect(typeof ok.data.runPlan.at).toBe("string");
    expect((await ticket(a)).runPlan).toEqual(ok.data.runPlan);

    // GET .../family rows carry each ticket's plan (null when none).
    const fam = (await d.api("GET", `${T}/${a}/family`)).data;
    expect(fam[0].runPlan).toEqual(ok.data.runPlan);
    expect((await d.api("GET", `${T}/${b}/family`)).data[0].runPlan).toBeNull();
  });

  test("a run's list is replaced whole, marks added steps, stays after the run, and the next run starts fresh", async () => {
    const first = [{ text: "Read the code", state: "doing" }, { text: "Add the route", state: "todo" }];
    const second = [{ text: "Read the code", state: "done" }, { text: "Fix the old test", state: "doing" }, { text: "Add the route", state: "todo" }];
    const third = [{ text: "Check the result", state: "doing" }];
    const marker = s.set("plan", [
      { summary: "Planned.", calls: [{ method: "POST", path: `${T}/{ticket}/run-plan`, body: { items: first } }, { method: "POST", path: `${T}/{ticket}/run-plan`, body: { items: second } }] },
      { summary: "Again.", calls: [{ method: "POST", path: `${T}/{ticket}/run-plan`, body: { items: third } }] },
    ]);
    const id = await newTicket("Plan run", { body: `Do it. ${marker}`, status: "ready", mode: "auto" });
    // The run end clears runStartedAt a moment after the status settles (runloop board.rs), so wait for both.
    const v = await settled(d, SLUG, id, (x) => x.runCount === 1 && !x.runStartedAt);
    const out = s.out("plan");
    expect(out.map((o) => o.status)).toEqual([200, 200]);
    const [one, two] = out.map((o) => o.data.runPlan);
    expect(typeof one.runStartedAt).toBe("string");
    expect(bare(one.items)).toEqual(first);
    expect(two.runStartedAt).toBe(one.runStartedAt);
    expect(Date.parse(two.at)).toBeGreaterThanOrEqual(Date.parse(one.at));
    expect(bare(two.items)).toEqual([{ text: "Read the code", state: "done" }, { text: "Fix the old test", state: "doing", added: true }, { text: "Add the route", state: "todo" }]);
    // Step times: the done step ran from its first doing to its tick, the next one starts there.
    expect(two.items[0].startedAt).toBe(one.items[0].startedAt);
    expect(two.items[0].endedAt).toBe(two.at);
    expect(two.items[1].startedAt).toBe(two.at);
    // The run ended: the list stays as it was.
    expect(v.runStartedAt ?? null).toBeNull();
    expect(v.runPlan).toEqual(two);
    expect(v.runPlanHistory ?? null).toBeNull();

    expect((await d.api("POST", `${T}/${id}/chat`, { text: "One more thing." })).status).toBe(202);
    await until(() => s.out("plan").length === 3, 30_000, "second run's plan");
    const w = await settled(d, SLUG, id, (x) => x.runCount === 2);
    const three = s.out("plan")[2].data.runPlan;
    expect(bare(three.items)).toEqual(third);
    expect(three.runStartedAt).not.toBe(one.runStartedAt);
    expect(w.runPlan).toEqual(three);
    expect(w.runPlanHistory).toEqual([two]);
  }, 60_000);

  test("the set_plan tool saves the list from a run and is refused outside one", async () => {
    const host = await newTicket("Tool host");
    const run: Mcp = await startMcp(d, { env: { CKANBAN_TICKET: `${SLUG}/${host}` } });
    const user: Mcp = await startMcp(d);
    try {
      const r = await run.call("set_plan", { items: [{ text: "Read", state: "done" }, { text: "Write", state: "doing" }, { text: "Old idea", state: "dropped" }, { text: "Test", state: "todo" }] });
      expect(r.text).toBe(`Saved the plan of ${host}: 1 of 3 steps done, now: Write.`);
      expect((await ticket(host)).runPlan.items.length).toBe(4);
      const bad = await run.call("set_plan", { items: [{ text: "a", state: "soon" }] });
      expect(bad.isError).toBe(true);
      expect(bad.text).toContain("use todo, doing, done or dropped");
      expect((await user.call("set_plan", { items: [{ text: "x", state: "todo" }] })).text).toBe("set_plan works inside a board run or ticket chat, on its own ticket");
    } finally {
      await run.close();
      await user.close();
    }
  });

  test("the set_plan tool takes the likely wrong names and saves the correct ones", async () => {
    const host = await newTicket("Tool names");
    const run: Mcp = await startMcp(d, { env: { CKANBAN_TICKET: `${SLUG}/${host}` } });
    const read = { text: "Read", state: "done" };
    const write = { text: "Write", state: "doing" };
    try {
      const wrong: string[] = [];
      const forms: [string, Record<string, unknown>, Record<string, unknown>[]][] = [
        ["steps", { steps: [read, write] }, [read, write]],
        ["items as text", { items: JSON.stringify([write]) }, [write]],
        ["steps as text", { steps: JSON.stringify([read]) }, [read]],
        ["title", { items: [{ title: "Named", state: "done" }] }, [{ text: "Named", state: "done" }]],
        ["status", { items: [{ text: "Ticked", status: "done" }] }, [{ text: "Ticked", state: "done" }]],
        ["pending", { items: [{ text: "P", state: "pending" }] }, [{ text: "P", state: "todo" }]],
        ["in_progress", { items: [{ text: "I", state: "in_progress" }] }, [{ text: "I", state: "doing" }]],
        ["completed", { items: [{ text: "C", state: "completed" }] }, [{ text: "C", state: "done" }]],
        // The shape a real first call had (t_20261225_fbkf).
        [
          "all at once",
          { steps: JSON.stringify([{ title: "Look", status: "done" }, { title: "Build", status: "doing" }, { title: "Test", status: "pending" }, { title: "Land", status: "pending" }]) },
          [{ text: "Look", state: "done" }, { text: "Build", state: "doing" }, { text: "Test", state: "todo" }, { text: "Land", state: "todo" }],
        ],
        [
          "the correct name wins",
          { items: [{ text: "Right", title: "Wrong", state: "doing", status: "done" }], steps: [{ text: "Other", state: "todo" }] },
          [{ text: "Right", state: "doing" }],
        ],
      ];
      for (const [name, args, want] of forms) {
        const r = await run.call("set_plan", args);
        const saved = bare((await ticket(host)).runPlan?.items ?? []).map(({ added: _a, ...rest }) => rest);
        if (r.isError || !Bun.deepEquals(saved, want)) wrong.push(`${name}: ${r.text.slice(0, 80)} | saved ${JSON.stringify(saved)}`);
      }
      expect(wrong).toEqual([]);
    } finally {
      await run.close();
    }
  });

  test("the set_plan tool still refuses what it can't read, under any name", async () => {
    const host = await newTicket("Tool refusals");
    const run: Mcp = await startMcp(d, { env: { CKANBAN_TICKET: `${SLUG}/${host}` } });
    try {
      for (const [args, words] of [
        [{}, "whole list"],
        [{ steps: "read, then write" }, "whole list"],
        [{ items: '{"text":"a"}' }, "whole list"],
        [{ steps: "[]" }, "empty"],
        [{ steps: [{ status: "done" }] }, "step 1 needs a text"],
        [{ steps: [{ title: "  " }] }, "empty text"],
        [{ steps: [{ title: "a", status: "soon" }] }, 'step 1 has state "soon"; use todo, doing, done or dropped'],
        [{ items: [{ text: "a", state: "soon", status: "done" }] }, 'step 1 has state "soon"'],
      ] as const) {
        const r = await run.call("set_plan", args as Record<string, unknown>);
        expect(r.isError).toBe(true);
        expect(r.text).toContain(words);
      }
      expect((await ticket(host)).runPlan ?? null).toBeNull();
    } finally {
      await run.close();
    }
  });

  test("a card note reminds the run when its plan hasn't changed since the previous note", async () => {
    const id = await newTicket("Plan reminder");
    const own = { [RUN]: `${SLUG}/${id}` };
    const note = async (text: string) => {
      const r = await d.api("POST", `${T}/${id}/note`, { text }, own);
      expect(r.status).toBe(200);
      return r.data.planReminder ?? null;
    };
    const items = [{ text: "Read the code", state: "done" }, { text: "Add the route", state: "doing" }, { text: "Write the tests", state: "todo" }];
    // No plan yet: no reminder.
    expect(await note("Started")).toBeNull();
    expect((await d.api("POST", plan(id), { items }, own)).status).toBe(200);
    // The plan changed after the previous note: no reminder.
    expect(await note("Read the code; next: the route")).toBeNull();
    // Nothing changed since that note: the reminder names the step on now.
    expect(await note("Still on the route")).toBe('Your plan still shows "Add the route" as the step on now (updated just now); call set_plan if a step changed.');
    // No step doing: the first todo one.
    expect((await d.api("POST", plan(id), { items: [items[0], { text: "Add the route", state: "done" }, items[2]] }, own)).status).toBe(200);
    expect(await note("Route done")).toBeNull();
    expect(await note("Tests next")).toBe('Your plan still shows "Write the tests" as the next step (updated just now); call set_plan if a step changed.');
    // Saved times keep the order of the writes even inside one millisecond: a list is newer than the note before it,
    // and a note is never older than the list before it.
    const noteAt = async () => (await ticket(id)).runNoteAt as string;
    const before = await noteAt();
    const planned = (await d.api("POST", plan(id), { items }, own)).data.runPlan.at as string;
    expect(planned > before).toBe(true);
    expect(await note("Back on the route")).toBeNull();
    expect((await noteAt()) >= planned).toBe(true);
    expect(await note("Still the route")).toBe('Your plan still shows "Add the route" as the step on now (updated just now); call set_plan if a step changed.');
    // Clearing the note never reminds.
    expect(await note("")).toBeNull();
    // Every step done or dropped: no reminder.
    expect((await d.api("POST", plan(id), { items: [items[0], { text: "Add the route", state: "done" }, { text: "Write the tests", state: "dropped" }] }, own)).status).toBe(200);
    expect(await note("All done")).toBeNull();
    expect(await note("Really done")).toBeNull();

    // The set_note tool adds the line under its answer.
    expect((await d.api("POST", plan(id), { items }, own)).status).toBe(200);
    const run: Mcp = await startMcp(d, { env: { CKANBAN_TICKET: `${SLUG}/${id}` } });
    try {
      expect((await run.call("set_note", { text: "First after the plan" })).text).toBe(`The card of ${id} now shows: First after the plan`);
      expect((await run.call("set_note", { text: "Second" })).text).toBe(
        `The card of ${id} now shows: Second\nYour plan still shows "Add the route" as the step on now (updated just now); call set_plan if a step changed.`,
      );
    } finally {
      await run.close();
    }
  });

  test("a run's first card note and a plan from an earlier run give no reminder", async () => {
    const stale = [{ text: "Old step", state: "doing" }];
    const marker = s.set("remind", [
      { summary: "One.", calls: [{ method: "POST", path: `${T}/{ticket}/run-plan`, body: { items: stale } }, { method: "POST", path: `${T}/{ticket}/note`, body: { text: "a" } }, { method: "POST", path: `${T}/{ticket}/note`, body: { text: "b" } }] },
      { summary: "Two.", calls: [{ method: "POST", path: `${T}/{ticket}/note`, body: { text: "c" } }, { method: "POST", path: `${T}/{ticket}/note`, body: { text: "d" } }] },
    ]);
    const id = await newTicket("Reminder runs", { body: `Do it. ${marker}`, status: "ready", mode: "auto" });
    await settled(d, SLUG, id, (x) => x.runCount === 1);
    expect((await d.api("POST", `${T}/${id}/chat`, { text: "Again." })).status).toBe(202);
    await until(() => s.out("remind").length === 5, 30_000, "second run's notes");
    await settled(d, SLUG, id, (x) => x.runCount === 2);
    const got = s.out("remind").map((o) => o.data.planReminder ?? null);
    // Run one: plan, first note (none), second note (reminder). Run two: the plan is the first run's, so none.
    expect(got.slice(1)).toEqual([null, 'Your plan still shows "Old step" as the step on now (updated just now); call set_plan if a step changed.', null, null]);
  }, 60_000);
});
