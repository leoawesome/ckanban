// Outside-in contract: meetings (contracts/api.md "Huddles: a meeting called from a desk"). Who can come
// (GET /tickets/:id/meeting/options), starting with some (`only`) or waiting for all (`waitUntil`: shown, cancelled,
// kept over a board restart), how far it is, the one merged list with who found what, and a teammate deleted while
// the meeting goes on. The old "twin" reviewers are gone: old meetings with one still open and read as one list, the
// saved switch and the old route do nothing. Last, legacy reviews can finish after restart.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fixtureBot, startRoomDaemon } from "./huddle-bots";
import { type Daemon, until } from "./daemon";
import YAML from "yaml";
import { parseTicketFile, readJsonl } from "./files";

const SLUG = "meet";
const base = `/api/profiles/${SLUG}`;
const RUN = "x-ckanban-run";
const AGENT = "x-ckanban-huddle-agent";

const readJson = (f: string) => JSON.parse(readFileSync(f, "utf8"));
const huddleFile = (d: Daemon, hid: string) => join(d.home, "profiles", SLUG, "huddles", `${hid}.json`);
const texts = (d: Daemon, hid: string) => readJsonl(join(d.home, "profiles", SLUG, "huddles", `${hid}.messages.jsonl`)).map((m: any) => m.text as string);
const ticket = async (d: Daemon, title: string, body = "Host.") => (await d.api("POST", `${base}/tickets`, { title, body })).data;
const get = async (d: Daemon, hid: string) => (await d.api("GET", `${base}/huddles/${hid}`)).data;
const seat = (h: any, handle: string) => h.participants.find((p: any) => p.handle === handle);
const close = (d: Daemon, hid: string) => d.api("POST", `${base}/huddles/${hid}/close`, {});
const options = (d: Daemon, tid: string) => d.api("GET", `${base}/tickets/${tid}/meeting/options`);
/** Calls the huddle's API as helper `handle`, as its own run would. */
function asSeat(d: Daemon, h: any, handle: string, method: string, path: string, body?: unknown) {
  const { token } = seat(readJson(huddleFile(d, h.id)), handle);
  return d.api(method, `${base}/huddles/${h.id}${path}`, body, { [RUN]: `${SLUG}/${h.hostTicket}`, [AGENT]: `${h.id}/${handle}/${token}` });
}
const teammate = async (d: Daemon, name: string, provider: string) => {
  fixtureBot(d,name,{provider});
  expect((await d.api("POST", `${base}/huddle-presets`, { name, prompt: "Check the work.", provider })).status).toBeLessThan(300);
};
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();

describe("calling a meeting", () => {
  let d: Daemon;
  beforeAll(async () => {
    const out = join(mkdtempSync(join(tmpdir(), "ck-meet-")), "signed-out.json");
    writeFileSync(out, JSON.stringify({ signedOut: true }));
    d = await startRoomDaemon({ env: { FAKE_AGY_STATE: out, FAKE_GROK_STATE: out, FAKE_ENV_KEYS: "CKANBAN_HUDDLE_AGENT" } });
    expect((await d.api("POST", "/api/profiles", { name: "Meet", path: d.project })).status).toBe(201);
    await teammate(d, "reader", "claude");
    await teammate(d, "checker", "claude");
    await teammate(d, "gpt", "codex");
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
  }, 30_000);

  test("options: squads with their purpose and people, who can come now; starting nothing and adding nobody", async () => {
    const t = await ticket(d, "Which name?");
    const r = await options(d, t.id);
    expect(r.status).toBe(200);
    expect(r.data.ticketId).toBe(t.id);
    expect(r.data.open).toBeNull();
    const quick = r.data.squads.find((s: any) => s.name === "auto-review");
    expect(quick.purpose).toBeString();
    expect(quick.purpose.length).toBeGreaterThan(10);
    expect(quick.of).toBe(quick.people.length);
    expect(quick.canCome).toBe(quick.people.filter((p: any) => p.canCome).length);
    expect(r.data.teammates.map((p: any) => p.name).sort()).toEqual(["checker", "gpt", "pip", "reader"]);
    expect(r.data.teammates.find((p: any) => p.name === "reader")).toEqual({ botId:fixtureBot(d,"reader"),role:"reader",roleId:null,handle: "reader", name: "reader", ai: "claude", lead: false, canCome: true, restsTill: null, why: null, credit: null });
    // Looking adds no teammate and starts nothing.
    expect(readJson(join(d.home, "profiles", SLUG, "huddle-presets.json")).map((p: any) => p.name).sort()).toEqual(["checker", "gpt", "reader"]);
    expect((await options(d, "t_20200101_none")).status).toBe(404);
    expect((await d.api("GET", `${base}/huddles`)).data).toEqual([]);
  }, 60_000);

  test("who rests till when: an AI at its limit; start with some names who was left out", async () => {
    // Codex hits its limit in a turn that says LIMIT, resetting in 2 hours.
    const a = await ticket(d, "LIMIT reached on Codex");
    const ha = (await d.api("POST", `${base}/huddles`, { ticketId: a.id, roster: [{ botId: fixtureBot(d,"gpt") }] })).data;
    await until(async () => (["fallback", "paused", "waiting"].includes(seat((await get(d, ha.id)).huddle, "gpt").ai.state) ? true : null), 40_000, "Codex at its limit");
    await close(d, ha.id);

    const t = await ticket(d, "Is the guard safe?");
    const gpt = (await options(d, t.id)).data.teammates.find((p: any) => p.name === "gpt");
    expect(gpt).toMatchObject({ ai: "codex", canCome: false, credit: null, why: "Codex hit its usage limit" });
    expect(Date.parse(gpt.restsTill)).toBeGreaterThan(Date.now() + 3_600_000);

    const roster = [{ botId: fixtureBot(d,"reader") }, { botId: fixtureBot(d,"checker") }, { botId: fixtureBot(d,"gpt") }];
    expect((await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster, only: ["nobody"] })).status).toBe(400);
    expect((await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster, only: [] })).status).toBe(400);
    expect((await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster, only: ["reader"], waitUntil: inMs(5000) })).status).toBe(400);
    const r = await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster, only: ["reader", "@checker"], question: "Is the guard safe for guests?" });
    expect(r.status).toBe(201);
    const h = r.data;
    expect(h.topic).toBe("Is the guard safe for guests?");
    expect(h.participants.map((p: any) => p.handle)).toEqual(["you", "main", "reader", "checker"]);
    expect(h.leftOut).toEqual([{ handle: "gpt", name: "gpt", restsTill: gpt.restsTill, why: "Codex hit its usage limit" }]);
    expect(texts(d, h.id).find((x) => x.startsWith("Went ahead without @gpt"))).toBeString();
    expect((await options(d, t.id)).data.open).toEqual({ id: h.id, waitUntil: null });
    await close(d, h.id);
  }, 90_000);

  test("progress, what each one is doing, the merged list with both names, and a deleted teammate stays as gone", async () => {
    const t = await ticket(d, "Review the list");
    const h = (await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster: [{ botId: fixtureBot(d,"reader") }, { botId: fixtureBot(d,"checker") }] })).data;
    expect(h.progress).toMatchObject({ done: 0, total: 2 });
    const bug = "[MUST] src/a.ts:3 - going back skips page 2 - reset the page first";
    expect((await asSeat(d, h, "reader", "POST", "/messages", { text: `@main\n1. ${bug}\n2. [COULD] src/b.ts:9 - the name is unclear`, status: "done" })).status).toBe(201);
    const half = await until(async () => {
      const g = await get(d, h.id);
      return g.huddle.progress.done === 1 ? g : null;
    }, 20_000, "one of two done");
    expect(half.huddle.progress.line).toBe("1 of 2 done");
    expect(seat(half.huddle, "reader").doing).toBe("Found 2 things");
    expect(half.result).toBeNull();
    // Deleted while the meeting goes on: it stays, marked gone, and what it found stays.
    fixtureBot(d,"reader",null);
    expect((await d.api("DELETE", `${base}/huddle-presets/reader?scope=board`)).status).toBe(200);
    expect(seat((await get(d, h.id)).huddle, "reader")).toMatchObject({ gone: true, status: "done" });
    expect(seat((await get(d, h.id)).huddle, "checker").gone).toBe(false);
    expect((await asSeat(d, h, "checker", "POST", "/messages", { text: `@main ${"\n"}[MUST] src/a.ts:3 - going back skips page 2 of the list - reset the page`, status: "done" })).status).toBe(201);
    const all = await until(async () => {
      const g = await get(d, h.id);
      return g.result ? g : null;
    }, 20_000, "the result");
    expect(all.huddle.progress.line).toBe("2 of 2 done");
    expect(all.result.items).toEqual([
      { n: 1, level: "must", text: "src/a.ts:3 - going back skips page 2 - reset the page first", by: ["reader", "checker"] },
      { n: 2, level: "could", text: "src/b.ts:9 - the name is unclear", by: ["reader"] },
    ]);
    expect((await close(d, h.id)).status).toBe(200);
    const after = await get(d, h.id);
    expect(seat(after.huddle, "reader").gone).toBe(true);
    expect(after.result.items).toHaveLength(2);
    // A name changed is not a teammate deleted.
    await teammate(d, "reader", "claude");
  }, 90_000);

  test("a gallery role never creates a teammate or marks its real bot gone", async () => {
    const t = await ticket(d, "From the gallery");
    const h = (await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster: [{ preset: "designer" }, { botId: fixtureBot(d,"checker") }] })).data;
    expect(seat((await get(d, h.id)).huddle, "designer").gone).toBe(false);
    expect((await d.api("DELETE", `${base}/huddle-presets/designer?scope=board`)).status).toBe(409);
    const at = (await get(d, h.id)).huddle;
    expect([seat(at, "designer").gone, seat(at, "checker").gone]).toEqual([false, false]);
    expect((await close(d, h.id)).status).toBe(200);
    expect(seat((await get(d, h.id)).huddle, "designer").gone).toBe(false);
  }, 60_000);

  test("waits for everyone: shown, cancelled before it starts, and started by itself after a board restart", async () => {
    const t = await ticket(d, "Wait for all");
    const roster = [{ botId: fixtureBot(d,"reader") }, { botId: fixtureBot(d,"checker") }];
    expect((await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster, waitUntil: "soon" })).status).toBe(400);
    /** The helpers' runs of one huddle. */
    const runs = (hid: string) => (readJsonl(d.env.FAKE_ARGS_FILE) as any[]).filter((l) => (l.env?.CKANBAN_HUDDLE_AGENT ?? "").startsWith(`${hid}/`)).length;
    const h1 = (await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster, waitUntil: inMs(3_600_000) })).data;
    expect(h1.status).toBe("live");
    expect(Date.parse(h1.waitUntil)).toBeGreaterThan(Date.now() + 3_000_000);
    expect(h1.progress.line).toMatch(/^Starts at .+, when everyone can come$/);
    expect(seat(h1, "reader")).toMatchObject({ status: "paused", doing: "Waits for the others", ai: { meeting: true } });
    const off = (await close(d, h1.id)).data;
    expect(off).toMatchObject({ status: "closed", progress: { done: 0, line: "Called off before it started" } });
    expect(off.waitUntil ?? null).toBeNull();
    expect(off.cancelledAt).toBeString();
    expect(texts(d, h1.id)).toContain("Meeting called off by @you before it started.");
    expect((await get(d, h1.id)).result).toBeNull();
    expect(runs(h1.id)).toBe(0);

    const h2 = (await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster, waitUntil: inMs(8000) })).data;
    d.kill();
    await d.respawn();
    expect((await get(d, h2.id)).huddle.waitUntil).toBe(h2.waitUntil);
    expect(runs(h2.id)).toBe(0);
    const on = await until(async () => {
      const g = (await get(d, h2.id)).huddle;
      return !g.waitUntil ? g : null;
    }, 30_000, "the meeting to start");
    expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(h2.waitUntil));
    expect(on.status).toBe("live");
    await until(() => (runs(h2.id) >= 2 ? true : null), 30_000, "both helpers' runs");
    expect(seat((await get(d, h2.id)).huddle, "reader").ai.meeting).toBe(false);
    await close(d, h2.id);
  }, 120_000);

  test("waits on when someone's credit comes back later than the time asked", async () => {
    const t = await ticket(d, "Wait for Codex");
    const gpt = (await options(d, t.id)).data.teammates.find((p: any) => p.name === "gpt");
    // After the restart above the board learns Codex's limit again from its next turn.
    if (gpt.canCome) {
      const a = await ticket(d, "LIMIT again");
      const ha = (await d.api("POST", `${base}/huddles`, { ticketId: a.id, roster: [{ botId: fixtureBot(d,"gpt") }] })).data;
      await until(async () => ((await options(d, t.id)).data.teammates.find((p: any) => p.name === "gpt").canCome ? null : true), 40_000, "Codex at its limit");
      await close(d, ha.id);
    }
    const h = (await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster: [{ botId: fixtureBot(d,"gpt") }, { botId: fixtureBot(d,"reader") }], waitUntil: inMs(1500) })).data;
    const later = await until(async () => {
      const g = (await get(d, h.id)).huddle;
      return g.waitUntil && Date.parse(g.waitUntil) > Date.now() + 3_600_000 ? g : null;
    }, 20_000, "the later time");
    expect(seat(later, "reader").status).toBe("paused");
    await close(d, h.id);
  }, 90_000);
});

describe("old meetings with a twin", () => {
  let d: Daemon;
  beforeAll(async () => {
    d = await startRoomDaemon();
    expect((await d.api("POST", "/api/profiles", { name: "Meet", path: d.project })).status).toBe(201);
    await teammate(d, "reviewer", "claude");
    await teammate(d, "reviewer-codex", "codex");
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
  }, 30_000);

  test("a closed and an open one still read; the saved switch, the marker and the old route do nothing", async () => {
    const make = async (title: string) => {
      const t = await ticket(d, title);
      return (await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster: [{ preset: "reviewer" }, { botId: fixtureBot(d,"reviewer-codex") }] })).data;
    };
    const shut = await make("Old closed");
    const open = await make("Old open");
    await asSeat(d, open, "reviewer", "POST", "/messages", { text: "@main [MUST] the guard is open" });
    await close(d, shut.id);
    d.kill();
    await d.exited();
    // As the board wrote them when twins existed.
    for (const h of [shut, open]) {
      const j = readJson(huddleFile(d, h.id));
      Object.assign(seat(j, "reviewer-codex"), { twinOf: "reviewer", addedBy: "second-opinion" });
      if (h === shut) j.summary = `huddles/${h.id}/summary.md`;
      writeFileSync(huddleFile(d, h.id), JSON.stringify(j, null, 2));
    }
    const sum = join(d.home, "profiles", SLUG, "tickets", shut.hostTicket, "outputs", "huddles", shut.id, "summary.md");
    mkdirSync(dirname(sum), { recursive: true });
    writeFileSync(sum, "# Review\n\n### Both found: @reviewer and @reviewer-codex\n- [MUST] The guard is open\n\n### Only @reviewer\nNone.\n\n### Only @reviewer-codex\n- [COULD] No test for it\n");
    const pf = join(d.home, "profiles", SLUG, "huddle-presets.json");
    writeFileSync(pf, JSON.stringify(readJson(pf).map((p: any) => (p.name === "reviewer-codex" ? { ...p, twinOf: "reviewer" } : p)), null, 2));
    const prof = join(d.home, "profiles", SLUG, "profile.json");
    writeFileSync(prof, JSON.stringify({ ...readJson(prof), twinReviewers: true }, null, 2));
    await d.respawn();

    const g = await get(d, shut.id);
    expect(g.huddle.status).toBe("closed");
    const old = seat(g.huddle, "reviewer-codex");
    expect(old).toMatchObject({ kind: "agent", preset:"reviewer-codex" });
    for (const k of ["twinOf", "twin", "addedBy"]) expect(old[k]).toBeUndefined();
    expect(g.result.items).toEqual([
      { n: 1, level: "must", text: "The guard is open", by: ["reviewer", "reviewer-codex"] },
      { n: 2, level: "could", text: "No test for it", by: ["reviewer-codex"] },
    ]);
    // The twin of an open one reads what the other found, without posting first.
    const read = (await asSeat(d, open, "reviewer-codex", "GET", "")).data;
    expect(read.messages.some((m: any) => m.from === "reviewer")).toBe(true);
    expect((await d.api("POST", `${base}/huddles/${open.id}/twins`, { handle: "reviewer" })).status).toBe(404);
    expect((await close(d, open.id)).status).toBe(200);

    // Saving the board's settings with the old switch is no error and keeps nothing; the teammate's marker stays.
    expect((await d.api("PATCH", base, { twinReviewers: true, autoHuddles: true })).status).toBe(200);
    expect((await d.api("POST", `${base}/huddle-presets`, { name: "reviewer-codex", effort: "high" })).status).toBeLessThan(300);
    expect(readJson(pf).find((p: any) => p.name === "reviewer-codex").twinOf).toBe("reviewer");
  }, 120_000);
});

describe("legacy reviews after restart and manual plan reviews", () => {
  /** Only messages tagged by the test replay calls.json. */
  const CALLS = "LEGACYCALL";
  let d: Daemon;
  let dir: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ck-meet-auto-"));
    writeFileSync(join(dir, "calls.json"), "[]");
    d = await startRoomDaemon({ fakeMode: "call", env: { FAKE_CALLS_FILE: join(dir, "calls.json"), FAKE_CALL_OUT: join(dir, "out.jsonl"), FAKE_CALL_MATCH: CALLS, FAKE_HEARD_FILE: join(dir, "heard.jsonl") } });
    expect((await d.api("POST", "/api/profiles", { name: "Meet", path: d.project })).status).toBe(201);
    // A board that had the old switch on.
    expect((await d.api("PATCH", base, { twinReviewers: true })).status).toBe(200);
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);
  const heard = () => (existsSync(join(dir, "heard.jsonl")) ? (readJsonl(join(dir, "heard.jsonl")) as any[]) : []);
  const calls = (list: object[]) => writeFileSync(join(dir, "calls.json"), JSON.stringify(list));
  const answers = () => (existsSync(join(dir, "out.jsonl")) ? (readJsonl(join(dir, "out.jsonl")) as any[]) : []);
  const ticketNow = async (id: string) => (await d.api("GET", `${base}/tickets/${id}`)).data;
  function seedReview(id: string, huddleId: string | null) {
    const file = join(d.home, "profiles", SLUG, "tickets", id, "ticket.md");
    const { meta, body } = parseTicketFile(readFileSync(file, "utf8"));
    meta.status = "in_progress";
    meta.autoHuddle = { state: huddleId ? "live" : "waiting", huddleId, trigger: "asked", template: "custom", reason: "Guard changed", at: inMs(-1000) };
    meta.lastActivity = huddleId ? "Auto huddle: waiting for the review" : "Waiting for huddle slot";
    writeFileSync(file, `---\n${YAML.stringify(meta)}---\n${body}`);
  }

  test("an old wait resumes ordinary work without asking for another review", async () => {
    const t = await ticket(d, "Old waiting ticket", "Finish it.\n\n## Review huddle\nReviewer: security");
    d.kill();
    await d.exited();
    seedReview(t.id, null);
    await d.respawn();
    // Main tickets briefly return to Review before the restart event wakes them.
    await until(async () => (await ticketNow(t.id)).runCount > 0, 30_000, "the resumed run");
    expect(await goesOn(t.id)).toMatchObject({ autoHuddle: null, outcome: "done" });
    expect(heard().some(x => x.text.includes("Auto huddle slot free"))).toBe(false);
    expect((await d.api("GET", `${base}/huddles?ticket=${t.id}`)).data).toEqual([]);
  }, 90_000);

  /** Seed a room as saved by an older daemon, including the case of a scheduled meeting on the same host. */
  async function waitingForReview(title: string, { scheduledMeeting = false } = {}) {
    const t = await ticket(d, title, "Fix it.");
    let later;
    if (scheduledMeeting) {
      // Keep the meeting parked while the reviewer starts on a different ticket.
      const r = await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster: [{ role: "Checker", prompt: "Check it." }], waitUntil: inMs(3_600_000) });
      expect(r.status).toBe(201);
      later = r.data;
    }
    const host = scheduledMeeting ? await ticket(d, "Temporary host") : t;
    const r = await d.api("POST", `${base}/huddles`, { ticketId: host.id, roster: [{ role: "Security", prompt: "Check the guard." }] });
    expect(r.status).toBe(201);
    const h = r.data;
    await until(() => heard().find((x) => (x.env ?? "").startsWith(`${h.id}/security/`)) ?? null, 30_000, "the reviewer's run");
    d.kill();
    await d.exited();
    const file = huddleFile(d, h.id);
    const room = readJson(file);
    seat(room, "main").ticketId = t.id;
    writeFileSync(file, JSON.stringify({ ...room, hostTicket: t.id, auto: { reason: "Guard changed" } }));
    seedReview(t.id, h.id);
    if (later) {
      // Start the countdown only once both rooms share a host. Restart uses each paused seat's own timer.
      const meetingFile = huddleFile(d, later.id);
      const meeting = readJson(meetingFile);
      expect(meeting.waitUntil).toBe(later.waitUntil);
      later.waitUntil = inMs(8000);
      meeting.waitUntil = later.waitUntil;
      for (const p of meeting.participants) {
        if (p.aiState?.meeting) p.aiState.until = later.waitUntil;
      }
      writeFileSync(meetingFile, JSON.stringify(meeting));
    }
    await d.respawn();
    await idle(t.id);
    return { t, h: (await get(d, h.id)).huddle, later };
  }
  /** The ticket's run is over and it waits for its review. */
  const idle = (id: string) =>
    until(async () => {
      const x = await ticketNow(id);
      return x.status === "in_progress" && !x.runStartedAt && x.lastActivity === "Auto huddle: waiting for the review" ? x : null;
    }, 30_000, "the ticket to wait for its review");
  /** @main writes the summary with the one list. */
  function summary(t: any, h: any) {
    const sum = join(d.home, "profiles", SLUG, "tickets", t.id, "outputs", "huddles", h.id, "summary.md");
    mkdirSync(dirname(sum), { recursive: true });
    writeFileSync(sum, "# Review\n\n## Findings\n1. [MUST] Guests got in through guard.ts; fixed (found by @security)\n");
  }
  const closeRequest = (t: any, h: any) => ({ method: "POST", path: `${base}/huddles/${h.id}/close-request`, headers: { [RUN]: `${SLUG}/${t.id}` }, body: { reason: "fixed" } });
  const goesOn = (id: string) =>
    until(async () => {
      const x = await ticketNow(id);
      return !x.autoHuddle && !x.runStartedAt && ["review", "done"].includes(x.status) ? x : null;
    }, 60_000, "the ticket to finish its run");

  test("a Review huddle ticket: one reviewer, no twin, its report wakes @main, the close ends it and the ticket goes on", async () => {
    const { t, h } = await waitingForReview("Fix the guard");
    expect(h.auto.reason).toBe("Guard changed");
    expect(h.participants.map((p: any) => p.handle)).toEqual(["you", "main", "security"]);
    expect(h.waitUntil ?? null).toBeNull();
    expect(h.leftOut ?? null).toBeNull();
    // @main closes the review in the turn its report starts, as a real run does: that turn goes on until `go` exists.
    const go = join(dir, "close-now");
    const before = answers().length;
    calls([{ ...closeRequest(t, h), waitFile: go }]);
    expect((await asSeat(d, h, "security", "POST", "/messages", { text: `@main\n[MUST] guard.ts:3 - guests get in - check the role\n\n${CALLS}`, status: "done" })).status).toBe(201);
    const main = (await until(() => heard().find((x) => !x.env && x.text.includes("guests get in")) ?? null, 40_000, "@main's turn with the report")) as any;
    expect(main.text).toContain("## Findings");
    expect(main.text).not.toContain("Both found");
    expect((await get(d, h.id)).result.items).toEqual([{ n: 1, level: "must", text: "guard.ts:3 - guests get in - check the role", by: ["security"] }]);
    // @main fixes it, writes the summary and closes (an automatic review closes at once).
    summary(t, h);
    writeFileSync(go, "");
    expect((await until(() => answers()[before] ?? null, 30_000, "@main's close")).status).toBe(200);
    calls([]);
    expect((await get(d, h.id)).huddle.status).toBe("closed");
    expect((await goesOn(t.id)).autoHuddle).toBeNull();
    expect((await get(d, h.id)).result.items).toEqual([{ n: 1, level: "must", text: "Guests got in through guard.ts; fixed", by: ["security"] }]);
    // That turn was the end of the work: nothing woke @main again.
    expect(heard().some((x) => !x.env && x.text.includes(`Your auto huddle ${h.id} is closed`))).toBe(false);
  }, 120_000);

  test("a meeting the user set for later doesn't block the review: it waits until the review is over, then starts", async () => {
    const { t, h, later } = await waitingForReview("Fix it before the meeting", { scheduledMeeting: true });
    expect((await options(d, t.id)).data.open.id).toBe(h.id);
    // Its time comes while the review goes on.
    await Bun.sleep(Math.max(0, Date.parse(later.waitUntil) + 4000 - Date.now()));
    expect((await get(d, later.id)).huddle.waitUntil).toBe(later.waitUntil);
    expect(heard().some((x) => (x.env ?? "").startsWith(`${later.id}/`))).toBe(false);
    summary(t, h);
    expect((await d.api("POST", `${base}/huddles/${h.id}/close-request`, { reason: "fixed" }, { [RUN]: `${SLUG}/${t.id}` })).status).toBe(200);
    await until(() => heard().find((x) => (x.env ?? "").startsWith(`${later.id}/`)) ?? null, 90_000, "the meeting to start");
    await close(d, later.id);
  }, 180_000);

  test("a review @main closes after its turn ended: the ticket isn't left in In progress, @main is woken to finish", async () => {
    const { t, h } = await waitingForReview("Fix the second guard");
    summary(t, h);
    expect((await d.api("POST", `${base}/huddles/${h.id}/close-request`, { reason: "fixed" }, { [RUN]: `${SLUG}/${t.id}` })).status).toBe(200);
    expect(await goesOn(t.id)).toMatchObject({ autoHuddle: null, outcome: "done" });
    expect(heard().filter((x) => !x.env && x.text.includes(`Your auto huddle ${h.id} is closed`))).toHaveLength(1);
  }, 120_000);

  // A reply in another ticket's huddle leaves the card as it is when it ends, so a review that closes meanwhile must
  // move the ticket on.
  for (const who of ["@main", "the user"]) {
    test(`a review ${who} closes while a reply in another huddle runs: the ticket goes on once the reply ends`, async () => {
      const { t, h } = await waitingForReview(`Fix the guard, closed by ${who}`);
      const other = await ticket(d, "Asks");
      const asks = (await d.api("POST", `${base}/huddles`, { ticketId: other.id, roster: [{ role: "Checker", prompt: "Check it." }] })).data;
      const guest = (await d.api("POST", `${base}/huddles/${asks.id}/invite`, { ticketId: t.id })).data.handle;
      const go = join(dir, `reply-ends-${t.id}`);
      const before = answers().length;
      calls([{ method: "GET", path: `${base}/tickets/${t.id}`, waitFile: go }]);
      expect((await d.api("POST", `${base}/huddles/${asks.id}/messages`, { text: `@${guest} How far is it? ${CALLS}` })).status).toBe(201);
      await until(() => heard().find((x) => !x.env && x.text.includes("How far is it?") && x.text.includes(asks.id)) ?? null, 30_000, "the reply's run");
      summary(t, h);
      if (who === "@main") expect((await d.api("POST", `${base}/huddles/${h.id}/close-request`, { reason: "fixed" }, { [RUN]: `${SLUG}/${t.id}` })).status).toBe(200);
      else expect((await close(d, h.id)).status).toBe(200);
      expect((await ticketNow(t.id)).status).toBe("in_progress");
      writeFileSync(go, "");
      await until(() => answers()[before] ?? null, 30_000, "the reply's call");
      calls([]);
      // The user's close sends it to Review, as when nothing runs on it.
      expect(await goesOn(t.id)).toMatchObject(who === "@main" ? { outcome: "done" } : { status: "review", outcome: "stopped" });
      await close(d, asks.id);
    }, 120_000);
  }

  test("a plan review on a ticket in Planning: the lead gets its brief, reports once, @main answers and it closes", async () => {
    const t = await ticket(d, "Plan the import", "1. Read the file. 2. Save the rows.");
    expect((await d.api("PATCH", `${base}/tickets/${t.id}`, { status: "planning" })).status).toBe(200);
    const r = await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster: [], template: "plan-review" });
    expect(r.status).toBe(201);
    const h = r.data;
    expect(h).toMatchObject({ status: "live", template: "plan-review" });
    const lead = h.host;
    expect(lead).toBeString();
    await until(() => heard().find((x) => (x.env ?? "").startsWith(`${h.id}/${lead}/`)) ?? null, 30_000, "the lead's run");
    const others = h.participants.filter((p: any) => p.kind === "agent" && p.handle !== lead);
    for (const p of others) expect((await asSeat(d, h, p.handle, "POST", "/messages", { text: `@${lead} [SHOULD] plan step 2 - no check for empty rows - skip them`, status: "done" })).status).toBe(201);
    expect((await asSeat(d, h, lead, "POST", "/messages", { text: "@main The report: step 2 needs a check for empty rows.", status: "done" })).status).toBe(201);
    const main = (await until(() => heard().find((x) => !x.env && x.text.includes("step 2 needs a check")) ?? null, 40_000, "@main's turn")) as any;
    expect(main.text).toContain("a plan review of this ticket while it is in Planning");
    expect((await d.api("GET", `${base}/tickets/${t.id}`)).data.status).toBe("planning");
    const g = await get(d, h.id);
    expect(g.huddle.progress).toMatchObject({ done: others.length + 1, total: others.length + 1 });
    // The same thing from everyone is one line that names them all.
    expect(g.result.items).toEqual([{ n: 1, level: "should", text: "plan step 2 - no check for empty rows - skip them", by: others.map((p: any) => p.handle) }]);
    expect((await close(d, h.id)).data.status).toBe("closed");
  }, 120_000);
});
