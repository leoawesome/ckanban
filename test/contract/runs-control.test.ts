// Outside-in contract: what the user does around a ticket's run, on the fake Claude's per-ticket scripts: queued
// messages (send, edit, delete), fresh chat, fresh session, take-over, link-session, an old saved spending cap that
// runs ignore (fake mode budget stops only a run given a cap), a stalled run (no output for the board's stall time) and the stall actions, devices let go
// at a run's end, activity paging and the ticket's /usage. See contracts/api.md ("Ticket chat, runs and conversation",
// "Ticket cards, family, plans and work", "Browsers and devices").
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { parseTicketFile, readJsonl } from "./files";
import { Scripts, scriptDir, startedFeature, running, sessionSaved, settled, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
let anchor: string;
const SLUG = "control";
const T = `/api/profiles/${SLUG}/tickets`;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-control-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  expect((await d.api("POST", "/api/profiles", { name: "Control", path: d.project })).status).toBe(201);
  anchor = await startedFeature(d, SLUG);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const dir = (id: string) => join(d.home, "profiles", SLUG, "tickets", id);
const meta = (id: string) => parseTicketFile(readFileSync(join(dir(id), "ticket.md"), "utf8")).meta;
const comments = (id: string) => readJsonl(join(dir(id), "comments.jsonl"));

/** A ticket that isn't a main ticket (partOf), so its runs are plain work runs. */
async function create(title: string, body: string, status = "ready"): Promise<any> {
  const r = await d.api("POST", T, { title, body, status, mode: "auto", partOf: anchor });
  expect(r.status).toBe(201);
  return r.data;
}

describe("a start sent again", () => {
  test("from a page that still showed Backlog it changes nothing, while the work runs and after it; sent back on purpose it runs again", async () => {
    const gate = s.gate("again");
    const t = await create("Again", `x ${s.set("again", [{ waitFile: gate.file }, { summary: "Second round." }])}`, "backlog");
    const start = { status: "ready", sawStatus: "backlog" };
    expect((await d.api("PATCH", `${T}/${t.id}`, start)).status).toBe(200);
    await until(() => s.runs("again").length === 1, 30_000, "the fake to start");
    const mid = await d.api("PATCH", `${T}/${t.id}`, start);
    expect([mid.status, mid.data.status]).toEqual([200, "in_progress"]);
    // So does Move to Planning from that page.
    const plan = await d.api("PATCH", `${T}/${t.id}`, { status: "planning", sawStatus: "backlog" });
    expect([plan.status, plan.data.status]).toEqual([200, "in_progress"]);
    expect((await view(d, SLUG, t.id)).running).toBe(true);
    gate.release();
    await settled(d, SLUG, t.id, (x) => x.status === "review" && x.outcome === "done");
    const late = await d.api("PATCH", `${T}/${t.id}`, start);
    expect([late.status, late.data.status]).toEqual([200, "review"]);
    expect(s.runs("again").length).toBe(1);
    expect((await view(d, SLUG, t.id)).runCount).toBe(1);

    expect((await d.api("PATCH", `${T}/${t.id}`, { status: "ready", sawStatus: "review" })).status).toBe(200);
    await until(() => s.runs("again").length === 2, 30_000, "the second run");
    await settled(d, SLUG, t.id, (x) => x.status === "review" && x.runCount === 2);
    expect("sawStatus" in meta(t.id)).toBe(false);
  }, 60_000);

  test("Planning chosen on a ticket the page showed as working stops it and moves it", async () => {
    const gate = s.gate("back");
    const t = await create("Back", `x ${s.set("back", [{ waitFile: gate.file }])}`);
    await until(() => s.runs("back").length === 1, 30_000, "the fake to start");
    const moved = await d.api("PATCH", `${T}/${t.id}`, { status: "planning", sawStatus: "in_progress" });
    expect([moved.status, moved.data.status]).toEqual([200, "planning"]);
    gate.release();
    expect((await view(d, SLUG, t.id)).status).toBe("planning");
  }, 60_000);

  test("the same description saved twice is saved; another text on a stale one is refused", async () => {
    const t = await create("Twice", "one", "backlog");
    const save = { body: "two", expectedBody: "one" };
    expect((await d.api("PATCH", `${T}/${t.id}`, save)).status).toBe(200);
    expect((await d.api("PATCH", `${T}/${t.id}`, save)).status).toBe(200);
    expect((await d.api("PATCH", `${T}/${t.id}`, { body: "three", expectedBody: "one" })).status).toBe(409);
    expect((await view(d, SLUG, t.id)).body).toBe("two");
  });
});

describe("Mark done from an old page", () => {
  test("is refused while the ticket works again, and the run goes on; without the field Done still stops it", async () => {
    const gate = s.gate("olddone");
    const t = await create("Old done", `x ${s.set("olddone", [{ summary: "First." }, { waitFile: gate.file }, { waitFile: `${gate.file}.never` }])}`);
    await settled(d, SLUG, t.id, (x) => x.status === "review" && x.outcome === "done");
    expect((await d.api("PATCH", `${T}/${t.id}`, { status: "ready" })).status).toBe(200);
    await until(() => s.runs("olddone").length === 2, 30_000, "the second run");
    const old = await d.api("PATCH", `${T}/${t.id}`, { status: "done", sawStatus: "review" });
    expect(old.status).toBe(409);
    expect(old.data.error).toMatch(/^\S.* started working again\. Stop it first, or wait until it's finished\.$/);
    expect(await view(d, SLUG, t.id)).toMatchObject({ status: "in_progress", running: true });
    gate.release();
    await settled(d, SLUG, t.id, (x) => x.status === "review" && x.outcome === "done" && x.runCount === 2);
    // Nobody at work: the same press marks it done.
    expect((await d.api("PATCH", `${T}/${t.id}`, { status: "done", sawStatus: "review" })).data.status).toBe("done");

    expect((await d.api("PATCH", `${T}/${t.id}`, { status: "ready" })).status).toBe(200);
    await until(() => s.runs("olddone").length === 3, 30_000, "the third run");
    const wanted = await d.api("PATCH", `${T}/${t.id}`, { status: "done" });
    expect([wanted.status, wanted.data.status]).toEqual([200, "done"]);
    expect((await view(d, SLUG, t.id)).running).toBe(false);
    expect("sawStatus" in meta(t.id)).toBe(false);
  }, 90_000);
});

describe("queued messages", () => {
  test("a message sent while the run works is queued; after a Stop it is unsent and can be edited, sent or discarded", async () => {
    const gate = s.gate("queue");
    const t = await create("Queue", `x ${s.set("queue", [{ waitFile: gate.file }, { summary: "Answered the edited one." }])}`);
    // Claude itself is going (not only the board's setup before it).
    await until(() => s.runs("queue").length === 1, 30_000, "the fake to start");
    // The Stop below must leave a saved session, or the sent message can't resume it.
    await sessionSaved(d, s.runs("queue")[0].cwd, (await view(d, SLUG, t.id)).sessionId);
    const sent = await d.api("POST", `${T}/${t.id}/chat`, { text: "first note" });
    expect(sent.status).toBe(202);
    expect((await d.api("POST", `${T}/${t.id}/chat`, { text: "second note" })).status).toBe(202);
    expect((await d.api("POST", `${T}/${t.id}/stop`, {})).data.stopped).toBe(true);
    const v = await settled(d, SLUG, t.id, (x) => x.status === "review");
    expect(v.outcome).toBe("stopped");
    gate.release();
    // Messages the stopped run never read are kept as unsent (in ticket.md too).
    const queued = (v.queued ?? []) as any[];
    expect(queued.map((q) => q.text)).toEqual(["first note", "second note"]);
    expect(queued.every((q) => q.state === "unsent" && typeof q.id === "string" && typeof q.at === "string")).toBe(true);
    expect(meta(t.id).queued.map((q: any) => q.state)).toEqual(["unsent", "unsent"]);
    const [a, b] = queued;

    // Edit: empty text 400, unknown id 404.
    expect((await d.api("PATCH", `${T}/${t.id}/queued/${a.id}`, { text: " " })).status).toBe(400);
    expect((await d.api("PATCH", `${T}/${t.id}/queued/nope`, { text: "x" })).status).toBe(404);
    const edited = await d.api("PATCH", `${T}/${t.id}/queued/${a.id}`, { text: "first note, edited" });
    expect(edited.status).toBe(200);
    expect(edited.data.queued.find((q: any) => q.id === a.id).text).toBe("first note, edited");
    // Delete the second one.
    const del = await d.api("DELETE", `${T}/${t.id}/queued/${b.id}`);
    expect(del.status).toBe(200);
    expect(del.data.queued.map((q: any) => q.id)).toEqual([a.id]);
    expect((await d.api("DELETE", `${T}/${t.id}/queued/${b.id}`)).status).toBe(404);
    // Send the edited one: a run resumes the session with it.
    const go = await d.api("POST", `${T}/${t.id}/queued/${a.id}`, {});
    expect(go.status).toBe(202);
    await until(() => s.runs("queue").length === 2, 30_000, "run for the sent message");
    const after = await settled(d, SLUG, t.id, (x) => (x.queued ?? []).length === 0);
    expect(after.runCount).toBe(2);
    const second = s.runs("queue")[1];
    expect(second.args[second.args.indexOf("--resume") + 1]).toBe(v.sessionId);
    const prompt = second.prompt;
    expect(prompt).toContain("first note, edited");
    expect(prompt).not.toContain("second note");
  }, 60_000);

  test("a message from outside the board marks exactly its queued message; a run header wins; Send restarts the mark, Discard drops it", async () => {
    const gate = s.gate("outq");
    const t = await create("Outside queue", `x ${s.set("outq", [{ waitFile: gate.file }, { summary: "Read it." }])}`);
    await until(() => s.runs("outq").length === 1, 30_000, "the fake to start");
    await sessionSaved(d, s.runs("outq")[0].cwd, (await view(d, SLUG, t.id)).sessionId);
    const OUT = { "x-ckanban-source": "outside:claude-code" };
    // An older same-text message waits first: the mark still names the message this call queued.
    expect((await d.api("POST", `${T}/${t.id}/chat`, { text: "same words" }, OUT)).status).toBe(202);
    expect((await d.api("POST", `${T}/${t.id}/chat`, { text: "same words" }, OUT)).status).toBe(202);
    // A board run's header with an outside source: the run is the sender, no mark.
    await d.api("POST", `${T}/${t.id}/chat`, { text: "from a run" }, { ...OUT, "x-ckanban-run": `${SLUG}/${anchor}` });
    expect((await d.api("POST", `${T}/${t.id}/stop`, {})).data.stopped).toBe(true);
    const v = await settled(d, SLUG, t.id, (x) => x.status === "review");
    gate.release();
    const held = ((v.queued ?? []) as any[]).filter((q) => q.outside);
    expect(held.map((q) => [q.text, q.state, q.outside.host])).toEqual([["same words", "unsent", "Claude Code"], ["same words", "unsent", "Claude Code"]]);
    const marks = v.outsideIn as any[];
    expect(marks.map((m) => m.text)).toEqual(["same words", "same words"]);
    expect(marks.map((m) => m.qid)).toEqual(held.map((q) => q.id));
    expect(marks.every((m) => !m.out)).toBe(true);

    // Discard the first: its mark goes, the other stays.
    const del = await d.api("DELETE", `${T}/${t.id}/queued/${held[0].id}`);
    expect(del.status).toBe(200);
    expect(del.data.outsideIn.map((m: any) => m.qid)).toEqual([held[1].id]);
    // Send the second: same id, its mark starts over now, and gets `out` once Claude has read it.
    const before = Date.now();
    expect((await d.api("POST", `${T}/${t.id}/queued/${held[1].id}`, {})).status).toBe(202);
    const after = await settled(d, SLUG, t.id, (x) => !(x.queued ?? []).some((q: any) => q.outside));
    const mark = (after.outsideIn as any[])[0];
    expect(mark.qid).toBe(held[1].id);
    expect(Date.parse(mark.at)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(mark.out)).toBeGreaterThanOrEqual(Date.parse(mark.at));
  }, 60_000);
});

describe("sessions: fresh chat, fresh session, take-over, link-session", () => {
  test("fresh chat: the next message starts a new session; the old one is kept as an earlier session", async () => {
    const t = await create("Fresh chat", `x ${s.set("freshchat", [{}, {}])}`);
    const first = await settled(d, SLUG, t.id, (x) => x.status === "review");
    const r = await d.api("POST", `${T}/${t.id}/fresh-chat`, {});
    expect(r.status).toBe(200);
    expect(r.data.status).toBe("review");
    expect(r.data.sessionId).not.toBe(first.sessionId);
    expect(r.data.freshSession).toBe(true);
    expect(meta(t.id).earlierSessions.map((e: any) => e.sessionId)).toContain(first.sessionId);
    expect(comments(t.id).at(-1).text).toStartWith("Started a fresh chat");
    expect((await d.api("POST", `${T}/${t.id}/fresh-chat`, {}, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(403);
    expect((await d.api("POST", `${T}/${t.id}/chat`, { text: "new start" })).status).toBe(202);
    await until(() => s.runs("freshchat").length === 2, 30_000, "fresh chat run");
    await settled(d, SLUG, t.id, (x) => x.runCount === 2);
    const args = s.runs("freshchat")[1].args;
    expect(args[args.indexOf("--session-id") + 1]).toBe(r.data.sessionId);
    expect(args).not.toContain("--resume");
  }, 60_000);

  test("Planning to work: a ticked Apply & start begins the work in a fresh chat; a short or unknown planning chat is kept", async () => {
    const planned = async (name: string) => {
      const t = await create(`Planned ${name}`, `x ${s.set(name, [{ summary: "Planned." }, {}])}`, "planning");
      await until(() => s.runs(name).length === 1, 30_000, "the planning run");
      return settled(d, SLUG, t.id, (x) => x.sessionStarted === true && !x.running);
    };
    // Ticked: the old session becomes an earlier one, the note shows, and the first work run starts a new session
    // with the first-run prompt and a line on where the planning chat is.
    const a = await planned("planfresh");
    const r = await d.api("PATCH", `${T}/${a.id}`, { status: "ready", freshChat: true });
    expect(r.status).toBe(200);
    expect(meta(a.id).earlierSessions.map((e: any) => e.sessionId)).toContain(a.sessionId);
    expect(comments(a.id).some((c) => c.text.startsWith("Started a fresh chat for the work"))).toBe(true);
    await until(() => s.runs("planfresh").length === 2, 30_000, "the work run");
    const v = await settled(d, SLUG, a.id, (x) => x.status === "review");
    const work = s.runs("planfresh")[1];
    expect(work.args).not.toContain("--resume");
    expect(work.args[work.args.indexOf("--session-id") + 1]).toBe(v.sessionId);
    expect(v.sessionId).not.toBe(a.sessionId);
    expect(work.prompt).toContain("Board started work on the ticket");
    expect(work.prompt).toContain("# The planning chat");
    expect(meta(a.id).freshFromPlanning ?? null).toBeNull();
    expect(meta(a.id).freshChat).toBeUndefined();

    // No choice and a planning chat of unknown or small size (a drag, move_ticket): the work resumes it.
    const b = await planned("plankeep");
    expect((await d.api("PATCH", `${T}/${b.id}`, { status: "ready" })).status).toBe(200);
    await until(() => s.runs("plankeep").length === 2, 30_000, "the work run");
    await settled(d, SLUG, b.id, (x) => x.status === "review");
    const kept = s.runs("plankeep")[1];
    expect(kept.args[kept.args.indexOf("--resume") + 1]).toBe(b.sessionId);
    expect(kept.prompt).not.toContain("# The planning chat");
    expect(meta(b.id).earlierSessions ?? []).toEqual([]);
    expect((await d.api("PATCH", `${T}/${b.id}`, { freshChat: "yes" })).status).toBe(400);
  }, 90_000);

  test("fresh session: a new session and a work run at once; refused while running (409) and from a run (403)", async () => {
    const gate = s.gate("freshsess");
    const t = await create("Fresh session", `x ${s.set("freshsess", [{ waitFile: gate.file }, {}])}`);
    await running(d, SLUG, t.id);
    expect((await d.api("POST", `${T}/${t.id}/fresh-session`, {})).status).toBe(409);
    expect((await d.api("POST", `${T}/${t.id}/fresh-chat`, {})).status).toBe(409);
    gate.release();
    const first = await settled(d, SLUG, t.id, (x) => x.status === "review");
    expect((await d.api("POST", `${T}/${t.id}/fresh-session`, {}, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(403);
    const r = await d.api("POST", `${T}/${t.id}/fresh-session`, {});
    expect(r.status).toBe(200);
    expect(r.data.external).toBe(false);
    expect(r.data.ticket.sessionId).not.toBe(first.sessionId);
    await until(() => s.runs("freshsess").length === 2, 30_000, "fresh session run");
    const v = await settled(d, SLUG, t.id, (x) => x.runCount === 2);
    const args = s.runs("freshsess")[1].args;
    expect(args[args.indexOf("--session-id") + 1]).toBe(v.sessionId);
    expect(comments(t.id).some((c) => c.text.startsWith("Started a fresh session"))).toBe(true);
  }, 60_000);

  test("take-over with no terminal holding the session resumes the run here", async () => {
    const t = await create("Take over", `x ${s.set("takeover", [{}, {}])}`);
    const first = await settled(d, SLUG, t.id, (x) => x.status === "review");
    const r = await d.api("POST", `${T}/${t.id}/take-over`, {});
    expect(r.status).toBe(200);
    expect(r.data.external).toBe(false);
    await until(() => s.runs("takeover").length === 2, 30_000, "take-over run");
    await settled(d, SLUG, t.id, (x) => x.runCount === 2);
    const args = s.runs("takeover")[1].args;
    expect(args[args.indexOf("--resume") + 1]).toBe(first.sessionId);
    expect(comments(t.id).some((c) => c.text.startsWith("Took over the session"))).toBe(true);
    expect((await d.api("POST", `${T}/${t.id}/take-over`, {}, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(403);
  }, 60_000);

  test("link-session links an existing Claude session (Review, run count 0) and unlinks it", async () => {
    const t = await create("Linked", "x", "backlog");
    expect((await d.api("POST", `${T}/${t.id}/link-session`, { sessionId: "not-a-uuid" })).status).toBe(400);
    const sid = crypto.randomUUID();
    const r = await d.api("POST", `${T}/${t.id}/link-session`, { sessionId: sid });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ sessionId: sid, status: "review", runCount: 0, worktree: null });
    expect(meta(t.id)).toMatchObject({ sessionId: sid, status: "review" });
    const un = await d.api("POST", `${T}/${t.id}/link-session`, { sessionId: null });
    expect(un.status).toBe(200);
    expect(un.data.sessionId).toBeNull();
  });
});

describe("old spending cap", () => {
  test("a ticket saved with an old cap loads and runs to the end: the cap is ignored and never returned", async () => {
    const t = await create("Old cap", `x ${s.set("cap", [{ mode: "budget", summary: "Finished without a cap." }])}`, "backlog");
    // A ticket file from before the cap was removed: its cap, a stop at it and a "Continue with +$Y".
    const file = join(dir(t.id), "ticket.md");
    writeFileSync(file, readFileSync(file, "utf8").replace(/^---\n/, "---\nrunCapUsd: 1\ncapNextUsd: 0.05\ncapHit:\n  capUsd: 0.05\n"));
    expect(meta(t.id)).toMatchObject({ runCapUsd: 1, capHit: { capUsd: 0.05 } });
    const read = await d.api("GET", `${T}/${t.id}`);
    expect(read.status).toBe(200);
    expect("runCapUsd" in read.data || "capHit" in read.data || "capNextUsd" in read.data || "runCap" in read.data).toBe(false);
    // A cap sent now is ignored like any unknown field.
    expect((await d.api("PATCH", `${T}/${t.id}`, { runCapUsd: 0.05 })).status).toBe(200);
    expect((await d.api("PATCH", `${T}/${t.id}`, { status: "ready" })).status).toBe(200);
    const v = await settled(d, SLUG, t.id, (x) => x.status === "review");
    expect(v.outcome).toBe("done");
    expect(v.error ?? null).toBeNull();
    expect("capHit" in v || "runCapUsd" in v).toBe(false);
    expect(s.runs("cap")).toHaveLength(1);
    expect(s.runs("cap")[0].args).not.toContain("--max-budget-usd");
    expect(comments(t.id).some((c) => /cap/i.test(String(c.text)) && /Stopped at/.test(String(c.text)))).toBe(false);
  }, 60_000);
});

describe("devices", () => {
  test("a device a run takes is let go when the run ends", async () => {
    expect((await d.api("POST", "/api/devices", { name: "test-phone", description: "A phone" })).status).toBe(200);
    const t = await create("Uses the phone", `x ${s.set("device", [{
      calls: [{ method: "POST", path: `${T}/{ticket}/devices`, body: { action: "take", names: ["test-phone"] } }],
    }])}`);
    await settled(d, SLUG, t.id, (x) => x.status === "review");
    const [take] = s.out("device");
    expect(take.status).toBe(200);
    expect(take.data.ok).toBe(true);
    const list = await d.api("GET", "/api/devices");
    const phone = list.data.find((x: any) => x.name === "test-phone");
    expect(phone.using ?? []).toEqual([]);
    // devices.json keeps the time of the last grant.
    expect(readFileSync(join(d.home, "devices.json"), "utf8")).toContain("lastUsedAt");
  }, 60_000);
});

describe("activity paging and usage", () => {
  test("GET /activity pages the run log by byte offset; GET /usage lists the runs", async () => {
    // The page is 512 KB: the second run writes about 700 KB.
    const t = await create("Many runs", `x ${s.set("pages", [{}, { noiseKb: 700 }, {}])}`);
    await settled(d, SLUG, t.id, (x) => x.status === "review");
    for (const text of ["two", "three"]) {
      expect((await d.api("POST", `${T}/${t.id}/chat`, { text })).status).toBe(202);
      await settled(d, SLUG, t.id, (x) => x.runCount === (text === "two" ? 2 : 3));
    }
    const all = readJsonl(join(dir(t.id), "activity.jsonl"));
    const first = await d.api("GET", `${T}/${t.id}/activity`);
    expect(first.status).toBe(200);
    expect(typeof first.data.before).toBe("number");
    expect(first.data.entries.length).toBeLessThan(readJsonl(join(dir(t.id), "activity.jsonl")).length);
    let entries = [...first.data.entries];
    // before: the byte offset to ask for the earlier page with, null on the first page of the file.
    let before: number | null = first.data.before;
    let pages = 1;
    while (before !== null) {
      const page = await d.api("GET", `${T}/${t.id}/activity?before=${before}`);
      expect(page.status).toBe(200);
      if (page.data.before !== null) expect(page.data.before).toBeLessThan(before);
      entries = [...page.data.entries, ...entries];
      before = page.data.before;
      pages++;
    }
    expect(pages).toBeGreaterThan(1);
    expect(entries.length).toBe(all.length);
    expect(entries).toEqual(all);
    expect([...new Set(entries.map((e) => e.run))]).toEqual([1, 2, 3]);
    expect((await d.api("GET", `${T}/${t.id}/activity?before=-1`)).status).toBe(400);
    expect((await d.api("GET", `${T}/${t.id}/activity?before=x`)).status).toBe(400);

    const usage = await d.api("GET", `${T}/${t.id}/usage`);
    expect(usage.status).toBe(200);
    expect(Array.isArray(usage.data.runs)).toBe(true);
    expect(usage.data.runs.length).toBe(3);
  }, 60_000);
});

describe("a stalled run", () => {
  test("no output for the board's stall time marks it stalled; restart resumes the same session", async () => {
    expect((await d.api("PATCH", `/api/profiles/${SLUG}`, { stallMinutes: 0.5 })).status).toBe(400);
    expect((await d.api("PATCH", `/api/profiles/${SLUG}`, { stallMinutes: 1 })).status).toBe(200);
    const t = await create("Goes quiet", `x ${s.set("stall", [{ waitFile: join(s.dir, "never") }, { summary: "Back again." }])}`);
    await running(d, SLUG, t.id);
    expect((await d.api("POST", `${T}/${t.id}/stall`, { action: "restart" })).status).toBe(409);
    expect((await d.api("POST", `${T}/${t.id}/stall`, { action: "bogus" })).status).toBe(400);
    expect((await d.api("POST", `${T}/${t.id}/stall`, { action: "wait" }, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(409);
    const stalled = await until(async () => {
      const x = await view(d, SLUG, t.id);
      return x.stalled ? x : null;
    }, 150_000, "the stall flag");
    expect(stalled.running).toBe(true);
    expect(meta(t.id).stalled).toBeTruthy();
    // The menu bar's list (activity.test.ts): stuck, once, not also as needing the user; the Inbox does list it.
    expect((await d.api("GET", "/api/inbox")).data.find((x: any) => x.id === t.id).attention.kind).toBe("stalled");
    const activity = (await d.api("GET", "/api/activity")).data;
    const rows = activity.items.filter((x: any) => x.id === t.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "stuck", kind: "run", title: "Goes quiet", reason: null });
    expect(Date.parse(activity.now) - Date.parse(rows[0].lastOutputAt)).toBeGreaterThan(50_000);
    expect(activity.counts).toMatchObject({ needsYou: activity.items.filter((x: any) => x.state === "needs_you").length, stuck: 1 });
    const session = stalled.sessionId;
    const r = await d.api("POST", `${T}/${t.id}/stall`, { action: "restart" });
    expect(r.status).toBe(200);
    await until(() => s.runs("stall").length === 2, 30_000, "restarted run");
    const v = await settled(d, SLUG, t.id, (x) => x.status === "review");
    expect(v.outcome).toBe("done");
    expect(v.stalled ?? null).toBeNull();
    const args = s.runs("stall")[1].args;
    expect(args[args.indexOf("--resume") + 1]).toBe(session);
    expect((await d.api("PATCH", `/api/profiles/${SLUG}`, { stallMinutes: 0 })).status).toBe(200);
  }, 240_000);
});
