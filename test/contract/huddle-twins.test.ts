// Outside-in contract: twin reviewers (contracts/api.md "Huddles: twin reviewers"). One tap on a helper's seat adds a
// twin of it on another AI (`POST /huddles/:hid/twins`): a saved teammate `<name>-<ai>` with `twinOf`, made once and
// reused after, never with a gallery link; a rename moves the link. The board setting `twinReviewers` (off by default)
// adds a twin of each reviewer seat to automatic reviews, or one note when no other AI can run.
//
// Each daemon's fake Claude runs in `call` mode so the host ticket's work run can start an automatic review (POST
// /huddles/auto with its own run header, as huddle-team.test.ts does).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";

const SLUG = "twins";
const base = `/api/profiles/${SLUG}`;
const RUN = "x-ckanban-run";

async function daemon(dir: string, env: Record<string, string> = {}) {
  writeFileSync(join(dir, "calls.json"), "[]");
  const d = await startDaemon({
    fakeMode: "call",
    env: { FAKE_CALLS_FILE: join(dir, "calls.json"), FAKE_CALL_OUT: join(dir, "out.jsonl"), FAKE_CALL_MATCH: "- When: after the work is done", ...env },
  });
  expect((await d.api("POST", "/api/profiles", { name: "Twins", path: d.project })).status).toBe(201);
  return d;
}

const presets = (d: Daemon) => JSON.parse(readFileSync(join(d.home, "profiles", SLUG, "huddle-presets.json"), "utf8")) as any[];
const texts = (d: Daemon, hid: string) => readJsonl(join(d.home, "profiles", SLUG, "huddles", `${hid}.messages.jsonl`)).map((m: any) => m.text as string);

/** Calls the huddle's API as helper `handle` (its token from the huddle file), as its own run would. */
async function asSeat(d: Daemon, h: any, handle: string, method: string, path: string, body?: unknown) {
  const token = JSON.parse(readFileSync(join(d.home, "profiles", SLUG, "huddles", `${h.id}.json`), "utf8")).participants.find((p: any) => p.handle === handle).token;
  return d.api(method, `${base}/huddles/${h.id}${path}`, body, { [RUN]: `${SLUG}/${h.hostTicket}`, "x-ckanban-huddle-agent": `${h.id}/${handle}/${token}` });
}

/** The host ticket's work run starts its automatic review (the "## Review huddle" section names one reviewer). */
async function autoReview(d: Daemon, dir: string, title: string) {
  const t = (await d.api("POST", `${base}/tickets`, { title, body: "Fix it.\n\n## Review huddle\nReviewer: security\nCheck the guard." })).data;
  const before = (() => { try { return readJsonl(join(dir, "out.jsonl")).length; } catch { return 0; } })();
  writeFileSync(join(dir, "calls.json"), JSON.stringify([{ method: "POST", path: `${base}/huddles/auto`, headers: { [RUN]: `${SLUG}/${t.id}` }, body: { reason: "Guard changed", trigger: "asked" } }]));
  expect((await d.api("PATCH", `${base}/tickets/${t.id}`, { status: "ready" })).status).toBe(200);
  const out = (await until(() => {
    try {
      const lines = readJsonl(join(dir, "out.jsonl"));
      return lines.length > before ? lines[before] : null;
    } catch {
      return null;
    }
  }, 30_000, "the run's call")) as any;
  writeFileSync(join(dir, "calls.json"), "[]");
  expect(out.status).toBe(201);
  return JSON.parse(out.text).huddle;
}

describe("every AI working", () => {
  let d: Daemon;
  let dir: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ck-twins-"));
    d = await daemon(dir);
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  test("a tap adds a twin on the first other AI; a later tap in another huddle reuses it; refusals are plain", async () => {
    expect((await d.api("POST", `${base}/teammate-gallery/reviewer`, {})).status).toBe(201);
    expect((await d.api("POST", `${base}/huddle-presets`, { name: "reviewer", provider: "claude", effort: "high" })).status).toBe(201);
    expect((await d.api("PUT", "/api/avatars/reviewer", { animal: "panda", tile: "teal" })).status).toBe(200);
    const t = (await d.api("POST", `${base}/tickets`, { title: "Twin host", body: "Host." })).data;
    const h = (await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster: [{ preset: "reviewer" }] })).data;
    const seat = h.participants.find((p: any) => p.handle === "reviewer");
    expect(seat.twin).toEqual({ of: null, can: true, why: null, seated: [] });
    expect(h.participants.find((p: any) => p.handle === "main").twin).toBeUndefined();

    const r = await d.api("POST", `${base}/huddles/${h.id}/twins`, { handle: "reviewer" });
    expect(r.status).toBe(201);
    expect(r.data.created).toBe(true);
    expect(r.data.twin).toMatchObject({ name: "reviewer-codex", twinOf: "reviewer", provider: "codex", model: null, gallery: null, providerPicked: true });
    expect(r.data.added).toMatchObject({ handle: "reviewer-codex", preset: "reviewer-codex", twinOf: "reviewer", kind: "agent" });
    expect(r.data.added.token).toBeUndefined();
    expect(r.data.added.addedBy).toBeUndefined();
    const twinSeat = r.data.huddle.participants.find((p: any) => p.handle === "reviewer-codex");
    expect(twinSeat.twin).toMatchObject({ of: "reviewer", can: false });
    expect(twinSeat.ai.saved.provider).toBe("codex");
    expect(r.data.huddle.participants.find((p: any) => p.handle === "reviewer").twin.seated).toEqual(["codex"]);
    expect(texts(d, h.id)).toContain("Added @reviewer-codex, a twin of @reviewer on Codex.");
    // Same face: the twin wears the copied teammate's saved look.
    expect((await d.api("GET", "/api/avatars")).data["reviewer-codex"]).toEqual({ animal: "panda", tile: "teal" });
    // Saved once, with no gallery link (so a squad's @reviewer seat never takes the twin).
    expect(presets(d).filter((p) => p.twinOf === "reviewer")).toHaveLength(1);
    expect(presets(d).find((p) => p.name === "reviewer").twinOf).toBeUndefined();

    // Refusals.
    const again = await d.api("POST", `${base}/huddles/${h.id}/twins`, { handle: "reviewer", provider: "codex" });
    expect(again.status).toBe(409);
    expect(again.data.error).toContain("already sits in this huddle");
    expect((await d.api("POST", `${base}/huddles/${h.id}/twins`, { handle: "reviewer", provider: "claude" })).data.error).toContain("already runs on Claude");
    expect((await d.api("POST", `${base}/huddles/${h.id}/twins`, { handle: "main" })).status).toBe(400);
    expect((await d.api("POST", `${base}/huddles/${h.id}/twins`, { handle: "reviewer-codex" })).data.error).toContain("a twin has no twin");
    expect((await d.api("POST", `${base}/huddles/${h.id}/twins`, { handle: "nobody" })).status).toBe(404);
    expect((await d.api("POST", `${base}/huddles/${h.id}/twins`, {})).status).toBe(400);
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);

    // Another huddle: the saved twin is reused, never a second one.
    const t2 = (await d.api("POST", `${base}/tickets`, { title: "Twin host 2", body: "Host." })).data;
    const h2 = (await d.api("POST", `${base}/huddles`, { ticketId: t2.id, roster: [{ preset: "reviewer" }] })).data;
    const r2 = await d.api("POST", `${base}/huddles/${h2.id}/twins`, { handle: "reviewer" });
    expect(r2.status).toBe(201);
    expect(r2.data).toMatchObject({ created: false, twin: { name: "reviewer-codex" } });
    expect(presets(d).filter((p) => p.twinOf === "reviewer")).toHaveLength(1);
    expect((await d.api("POST", `${base}/huddles/${h2.id}/close`, {})).status).toBe(200);

    // A rename moves the twin's link; the twin keeps its own name.
    expect((await d.api("POST", `${base}/huddle-presets/reviewer/rename`, { name: "checker" })).status).toBe(200);
    expect(presets(d).find((p) => p.name === "reviewer-codex").twinOf).toBe("checker");
  }, 90_000);

  test("a twin reads neither the other's posts nor the pinned findings until it has posted its own report", async () => {
    const t = (await d.api("POST", `${base}/tickets`, { title: "Twin read host", body: "Host." })).data;
    const h = (await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster: [{ preset: "security" }] })).data;
    expect((await d.api("POST", `${base}/huddles/${h.id}/twins`, { handle: "security", provider: "codex" })).status).toBe(201);
    expect((await asSeat(d, h, "security", "POST", "/messages", { text: "@main MUST: the guard is open" })).status).toBe(201);
    expect((await d.api("POST", `${base}/huddles/${h.id}/findings`, { action: "add", text: "the guard is open" })).status).toBe(200);

    const read = async (handle: string) => (await asSeat(d, h, handle, "GET", "")).data;
    const before = await read("security-codex");
    expect(before.you).toBe("security-codex");
    expect(before.messages.some((m: any) => m.from === "security")).toBe(false);
    expect(before.messages.some((m: any) => m.text.includes("pinned finding"))).toBe(false);
    expect(before.huddle.findings).toEqual([]);
    expect((await asSeat(d, h, "security-codex", "POST", "/findings", { action: "list" })).data).toEqual([]);
    // The seat that reported, and the user, see everything.
    expect((await read("security")).huddle.findings).toHaveLength(1);
    expect((await d.api("GET", `${base}/huddles/${h.id}`)).data.huddle.findings).toHaveLength(1);

    expect((await asSeat(d, h, "security-codex", "POST", "/messages", { text: "@main MUST: the guard is open" })).status).toBe(201);
    const after = await read("security-codex");
    expect(after.messages.some((m: any) => m.from === "security")).toBe(true);
    expect(after.messages.some((m: any) => m.text.includes("pinned finding f1"))).toBe(true);
    expect(after.huddle.findings).toHaveLength(1);
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
  }, 90_000);

  test("Second opinion is off by default; switched on, an automatic one-reviewer review gets a twin on Codex", async () => {
    expect((await d.api("GET", base)).data.twinReviewers).toBeUndefined();
    const off = await autoReview(d, dir, "Guard off");
    expect(off.participants.map((p: any) => p.handle)).toEqual(["you", "main", "security"]);
    expect((await d.api("POST", `${base}/huddles/${off.id}/close`, {})).status).toBe(200);

    expect((await d.api("PATCH", base, { twinReviewers: true })).data.twinReviewers).toBe(true);
    const on = await autoReview(d, dir, "Guard on");
    expect(on.participants.map((p: any) => p.handle)).toEqual(["you", "main", "security", "security-codex"]);
    expect(on.participants.find((p: any) => p.handle === "security-codex")).toMatchObject({ twinOf: "security", lead: false, addedBy: "second-opinion" });
    expect(texts(d, on.id)).toContain("Added @security-codex, a twin of @security on Codex.");
    expect((await d.api("POST", `${base}/huddles/${on.id}/close`, {})).status).toBe(200);
    expect((await d.api("PATCH", base, { twinReviewers: false })).data.twinReviewers).toBe(false);
  }, 120_000);
});

describe("no other AI can run", () => {
  let d: Daemon;
  let dir: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ck-twins-none-"));
    const out = join(dir, "signed-out.json");
    writeFileSync(out, JSON.stringify({ signedOut: true }));
    d = await daemon(dir, { FAKE_CODEX_STATE: out, FAKE_AGY_STATE: out, FAKE_GROK_STATE: out });
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  test("an automatic review gets no twin and one note; a tap is refused in plain words", async () => {
    expect((await d.api("PATCH", base, { twinReviewers: true })).status).toBe(200);
    const h = await autoReview(d, dir, "Guard alone");
    expect(h.participants.map((p: any) => p.handle)).toEqual(["you", "main", "security"]);
    const notes = texts(d, h.id).filter((t) => t.startsWith("Second opinion is on, but no other AI can run now, so @security has no twin"));
    expect(notes).toHaveLength(1);
    const tap = await d.api("POST", `${base}/huddles/${h.id}/twins`, { handle: "security" });
    expect(tap.status).toBe(409);
    expect(tap.data.error).toStartWith("No other AI can run now, so @security can't have a twin.");
    expect(presets(d).some((p) => p.twinOf)).toBe(false);
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
  }, 90_000);
});
