// Outside-in contract: a huddle helper runs on its teammate's own AI, model and effort, and follows the fallback,
// wait and pause rules when that AI can't run (contracts/api.md "Huddles: a helper's AI").
//
// Two daemons. The first has every AI working: a Codex teammate runs on its GPT model at its effort, a Claude one
// gets its effort, and the dollar cap stops the Claude helper only while a Codex one carries on on the user's plan.
// The second runs out of usage on purpose: the fake Codex hits its limit in any turn whose message says LIMIT (here
// the host ticket's title, which the first turn's digest carries), resetting in 2 hours; the fake Claude hits its
// limit once for the helper @pauser (FAKE_LIMIT_AGENT), resetting a few seconds later (FAKE_LIMIT_RESET_IN_S); Gemini
// and Grok are signed out. Its tests run in order: Codex stays at its limit from the first one on.
// More daemons have Claude installed but signed out, seen through the board's own sign-in check (`claude auth status`,
// answered by the fake from FAKE_AUTH_STATE_FILE), never by a state set by hand.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";

const SLUG = "seats";
const base = `/api/profiles/${SLUG}`;

async function board(d: Daemon) {
  expect((await d.api("POST", "/api/profiles", { name: "Seats", path: d.project })).status).toBe(201);
}

async function teammate(d: Daemon, body: Record<string, unknown>) {
  const r = await d.api("POST", `${base}/huddle-presets`, { prompt: "Check the work.", ...body });
  expect(r.status).toBeLessThan(300);
  return r.data;
}

async function huddle(d: Daemon, title: string, roster: unknown[], extra: Record<string, unknown> = {}) {
  const t = (await d.api("POST", `${base}/tickets`, { title, body: "Host." })).data;
  const r = await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster, ...extra });
  expect(r.status).toBe(201);
  return r.data;
}

const view = async (d: Daemon, hid: string) => (await d.api("GET", `${base}/huddles/${hid}`)).data.huddle;
const seat = async (d: Daemon, hid: string, handle: string) => (await view(d, hid)).participants.find((p: any) => p.handle === handle);
/** Posts in the huddle as helper `handle` (its token from the huddle file), as its own run would. */
async function postAs(d: Daemon, h: any, handle: string, text: string) {
  const token = JSON.parse(readFileSync(join(d.home, "profiles", SLUG, "huddles", `${h.id}.json`), "utf8")).participants.find((p: any) => p.handle === handle).token;
  const r = await d.api("POST", `${base}/huddles/${h.id}/messages`, { text }, { "x-ckanban-run": `${SLUG}/${h.hostTicket}`, "x-ckanban-huddle-agent": `${h.id}/${handle}/${token}` });
  expect(r.status).toBe(201);
  return r.data;
}
const messages = (d: Daemon, hid: string) => (existsSync(join(d.home, "profiles", SLUG, "huddles", `${hid}.messages.jsonl`)) ? readJsonl(join(d.home, "profiles", SLUG, "huddles", `${hid}.messages.jsonl`)) : []) as any[];
const notes = (d: Daemon, hid: string, part: string) => messages(d, hid).filter((m) => m.kind === "system" && m.text.includes(part));

describe("every AI working", () => {
  let d: Daemon;
  beforeAll(async () => {
    d = await startDaemon({ env: { FAKE_ENV_KEYS: "CKANBAN_HUDDLE_AGENT" } });
    await board(d);
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
  }, 30_000);

  test("owner can host a squad while a lead remains", async () => {
    await teammate(d, { name: "organizer", provider: "codex", lead: true, mode: "tagged" });
    const roster = [{ preset: "organizer" }];
    const template = "organized";
    expect((await d.api("POST", `${base}/huddle-templates`, { name: template, roster })).status).toBe(201);
    for (const [row, ownerHosts, host, mode] of [
      [{}, undefined, "organizer", "tagged"],
      [{ host: true }, undefined, "organizer", "monitor"],
      [{ host: true, mode: "tagged" }, undefined, "organizer", "tagged"],
      [{}, true, null, "tagged"],
    ] as const) {
      const h = await huddle(d, "Squad host", [{ ...roster[0], ...row }], { template, ownerHosts, waitUntil: new Date(Date.now() + 3600000).toISOString() });
      expect(h.host ?? null).toBe(host);
      expect(await seat(d, h.id, "organizer")).toMatchObject({ lead: true, mode });
      await d.api("POST", `${base}/huddles/${h.id}/close`, {});
    }
  }, 30_000);

  test("concurrent model edit cannot change a validated participant or leave rejected gallery additions", async () => {
    const edit = (model: string) => teammate(d, { name: "racer", provider: "codex", model });
    await edit("gpt-fake-1");
    const t = (await d.api("POST", `${base}/tickets`, { title: "Concurrent edit" })).data;
    const roster = [{ preset: "designer" }, { preset: "racer", huddleEffort: "high" }];
    const start = () => d.api("POST", `${base}/huddles`, { ticketId: t.id, roster, waitUntil: new Date(Date.now() + 3600000).toISOString() });
    const [r] = await Promise.all([start(), edit("gpt-fake-mini")]);
    if (r.status === 201) {
      const file = join(d.home, "profiles", SLUG, "huddles", `${r.data.id}.json`);
      const p = JSON.parse(readFileSync(file, "utf8")).participants.find((p: any) => p.handle === "racer");
      expect(p.savedAi.model).toBe("gpt-fake-1");
      await d.api("POST", `${base}/huddles/${r.data.id}/close`, {});
    } else {
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.data)).toContain("huddleEffort");
      expect((await d.api("GET", `${base}/huddle-presets`)).data.some((p: any) => p.name === "designer")).toBe(false);
    }
    roster[0] = { preset: "researcher" };
    expect((await start()).status).toBe(400);
    roster.splice(0, roster.length, { preset: "researcher" }, { preset: "researcher", huddleEffort: "invalid" });
    expect((await start()).status).toBe(400);
    expect((await d.api("GET", `${base}/huddle-presets`)).data.some((p: any) => p.name === "researcher")).toBe(false);
  }, 30_000);

  test("a Codex helper runs on its GPT model at its effort; a Claude helper gets its effort", async () => {
    await teammate(d, { name: "gptqa", provider: "codex", model: "gpt-fake-1", effort: "high" });
    await teammate(d, { name: "opusrev", provider: "claude", model: "opus", effort: "max" });
    const h = await huddle(d, "Mixed AIs", [{ preset: "gptqa" }, { preset: "opusrev" }]);
    const codex = (await until(() => {
      const log = readJsonl(d.env.FAKE_CODEX_LOG) as any[];
      const start = log.find((l) => l.method === "thread/start" && l.params.model === "gpt-fake-1");
      const turn = log.find((l) => l.method === "turn/start" && l.params.effort === "high");
      return start && turn ? { start, turn } : null;
    }, 30_000, "the Codex helper's run")) as any;
    expect(codex.start.params.model).toBe("gpt-fake-1");
    const claude = (await until(() => (readJsonl(d.env.FAKE_ARGS_FILE) as any[]).find((l) => (l.env?.CKANBAN_HUDDLE_AGENT ?? "").startsWith(`${h.id}/opusrev/`)) ?? null, 30_000, "the Claude helper's run")) as any;
    expect(claude.args[claude.args.indexOf("--effort") + 1]).toBe("max");
    expect(claude.args[claude.args.indexOf("--model") + 1]).toBe("opus");

    // The participant data: saved against now, on the user's plan for Codex.
    const g = await until(async () => {
      const p = await seat(d, h.id, "gptqa");
      return p?.ai?.now?.provider === "codex" && p.provider === "codex" ? p : null;
    }, 20_000, "gptqa's AI on the roster");
    expect(g.ai).toMatchObject({
      saved: { provider: "codex", model: "gpt-fake-1", effort: "high", picked: true, from: "teammate" },
      now: { provider: "codex", model: "gpt-fake-1", effort: "high" },
      state: "saved", until: null, reason: null, line: null, onPlan: true, newFromGallery: false,
    });
    const o = await seat(d, h.id, "opusrev");
    expect(o.ai).toMatchObject({ saved: { provider: "claude", model: "opus", effort: "max" }, now: { provider: "claude", model: "opus", effort: "max" }, onPlan: false });
    // Each helper message keeps the AI and model its run was on; the user's has neither.
    expect(await postAs(d, h, "gptqa", "@main checked")).toMatchObject({ from: "gptqa", provider: "codex", model: "gpt-fake-1" });
    expect(await postAs(d, h, "opusrev", "@main fine")).toMatchObject({ from: "opusrev", provider: "claude", model: "opus" });
    const mine = (await d.api("POST", `${base}/huddles/${h.id}/messages`, { text: "thanks" })).data;
    expect(mine.provider).toBeUndefined();
    expect(messages(d, h.id).find((m) => m.from === "gptqa" && m.text === "@main checked")).toMatchObject({ provider: "codex", model: "gpt-fake-1" });
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
  }, 90_000);

  test("one row changes effort and instructions for both copies in this huddle only", async () => {
    await teammate(d, { name: "auditor", provider: "claude", model: "opus", effort: "low" });
    const file = join(d.home, "profiles", SLUG, "huddle-presets.json");
    const before = readFileSync(file, "utf8");
    const run = async (id: string, handle: string, effort: string) => {
      const call = await until(() => (readJsonl(d.env.FAKE_ARGS_FILE) as any[]).find(l =>
        l.env?.CKANBAN_HUDDLE_AGENT?.startsWith(`${id}/${handle}/`)) ?? null, 30_000, handle);
      expect(call.args).toContain("--effort");
      expect(call.args[call.args.indexOf("--effort") + 1]).toBe(effort);
      return [call.prompt, ...call.args].join(" ");
    };
    const h = await huddle(d, "Temporary settings", [
      { preset: "auditor", count: 2, role: "Phone reviewer", focus: "Inspect tap targets.", huddleEffort: "max" },
      { preset: "auditor", handle: "other" },
    ]);
    for (const handle of ["auditor-1", "auditor-2"]) {
      const prompt = await run(h.id, handle, "max");
      expect(prompt).toContain(`You are @${handle} (Phone reviewer)`);
      expect(prompt).toContain("Focus: Inspect tap targets.");
      expect(prompt).toContain("Check the work.");
      expect((await seat(d, h.id, handle)).ai).toMatchObject({ saved: { effort: "low" }, now: { effort: "max" } });
    }
    expect(await run(h.id, "other", "low")).toContain("You are @other (other)");
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
    const next = await huddle(d, "Ordinary settings", [{ preset: "auditor" }]);
    const normal = await run(next.id, "auditor", "low");
    expect(normal).not.toContain("Phone reviewer");
    expect(normal).not.toContain("Inspect tap targets.");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect((await d.api("POST", `${base}/huddles/${next.id}/close`, {})).status).toBe(200);
  }, 90_000);

  test("effort must fit the selected teammate and never becomes a squad default", async () => {
    await teammate(d, { name: "validator", provider: "codex", model: "gpt-fake-mini" });
    const t = (await d.api("POST", `${base}/tickets`, { title: "Invalid effort" })).data;
    for (const huddleEffort of ["high", "", null, 1]) {
      const roster = [{ preset: "reviewer", teammate: "validator", huddleEffort }];
      const r = await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.data)).toContain("huddleEffort");
    }
    const roster = [{ preset: "validator", huddleEffort: "low" }];
    const saved = await d.api("POST", `${base}/huddle-templates`, { name: "checking", roster });
    expect(saved.status).toBe(201);
    expect(saved.data.roster[0]).not.toHaveProperty("huddleEffort");
  }, 30_000);

  test("the dollar cap stops the Claude helper only; the Codex one carries on on the user's plan", async () => {
    const h = await huddle(d, "Cap host", [{ preset: "gptqa" }, { preset: "reviewer" }], { maxCostUsd: 0.005 });
    // The Claude helper's first turn reports $0.01: over the $0.005 cap.
    const capped = await until(async () => {
      const x = await view(d, h.id);
      return x.claudeCapped ? x : null;
    }, 30_000, "the Claude cap");
    expect(capped.status).toBe("live");
    expect(capped.participants.find((p: any) => p.handle === "reviewer")).toMatchObject({ status: "stopped", statusReason: "the huddle's budget for Claude is spent" });
    expect(capped.participants.find((p: any) => p.handle === "gptqa").status).not.toBe("stopped");
    expect(capped.participants.find((p: any) => p.handle === "gptqa").costUsd ?? 0).toBe(0);
    const line = await until(() => notes(d, h.id, "■ Claude reached the $0.01 budget")[0], 10_000, "the cap note");
    expect(line.text).toContain("@gptqa run on your plan and carry on");
    expect(line.mentions).toEqual(["you"]);
    // The Codex helper still takes work.
    const before = (readJsonl(d.env.FAKE_CODEX_LOG) as any[]).filter((l) => l.method === "turn/start").length;
    expect((await d.api("POST", `${base}/huddles/${h.id}/messages`, { text: "@gptqa one more check please" })).status).toBe(201);
    await until(() => (readJsonl(d.env.FAKE_CODEX_LOG) as any[]).filter((l) => l.method === "turn/start").length > before || null, 30_000, "the Codex helper's next turn");
    expect((await view(d, h.id)).status).toBe("live");
    expect(notes(d, h.id, "■ Claude reached").length).toBe(1);
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
  }, 90_000);
});

describe("AIs at their usage limits", () => {
  let d: Daemon;
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "ck-seat-limit-"));
    // Gemini and Grok are signed out here, so Claude and Codex are the AIs that can run.
    const out = join(dir, "signed-out.json");
    writeFileSync(out, JSON.stringify({ signedOut: true }));
    d = await startDaemon({
      env: { FAKE_LIMIT_AGENT: "pauser", FAKE_LIMIT_ONCE_FILE: join(dir, "once"), FAKE_LIMIT_RESET_IN_S: "12", FAKE_AGY_STATE: out, FAKE_GROK_STATE: out },
    });
    await board(d);
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
  }, 30_000);

  test("Codex at its limit with a gallery-default seat: on Claude for the rest of the huddle, one note, no alert", async () => {
    await teammate(d, { name: "codexer", provider: "codex", providerPicked: false });
    const h = await huddle(d, "LIMIT reached on Codex", [{ preset: "codexer" }]);
    const p = await until(async () => {
      const x = await seat(d, h.id, "codexer");
      return x?.ai?.state === "fallback" && x.provider === "claude" ? x : null;
    }, 40_000, "the fallback to Claude");
    expect(p.ai).toMatchObject({ saved: { provider: "codex", picked: false }, now: { provider: "claude" }, state: "fallback", reason: "Codex hit its usage limit", onPlan: false });
    expect(p.ai.line).toBe("Codex hit its usage limit. On Claude for the rest of this huddle.");
    const note = await until(() => notes(d, h.id, "@codexer: Codex hit its usage limit. On Claude")[0], 10_000, "the fallback note");
    expect(note.mentions).toEqual([]);
    // It answers on Claude; still one note.
    await until(async () => ((await seat(d, h.id, "codexer")).status === "idle" ? true : null), 30_000, "codexer idle on Claude");
    expect(notes(d, h.id, "Codex hit its usage limit").length).toBe(1);
    // What it writes now says Claude, the AI its run is on.
    expect((await postAs(d, h, "codexer", "@main done")).provider).toBe("claude");
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
  }, 90_000);

  test("a hand-picked Codex seat whose reset is over 30 minutes away falls back at once, with one alert", async () => {
    await teammate(d, { name: "picky", provider: "codex" });
    const h = await huddle(d, "Picked by hand", [{ preset: "picky" }]);
    const p = await until(async () => {
      const x = await seat(d, h.id, "picky");
      return x?.ai?.state === "fallback" ? x : null;
    }, 40_000, "the fallback");
    expect(p.ai).toMatchObject({ saved: { provider: "codex", picked: true }, now: { provider: "claude" } });
    const alert = await until(() => notes(d, h.id, "heads-up")[0], 10_000, "the alert");
    expect(alert.text).toBe("@picky: Codex hit its usage limit. On Claude for the rest of this huddle. @you: heads-up, you picked Codex for @picky by hand.");
    expect(alert.mentions).toEqual(["you"]);
    // More work: no second alert, no wait.
    await until(async () => ((await seat(d, h.id, "picky")).status === "idle" ? true : null), 30_000, "picky idle");
    expect((await d.api("POST", `${base}/huddles/${h.id}/messages`, { text: "@picky once more" })).status).toBe(201);
    await until(() => (readJsonl(d.env.FAKE_ARGS_FILE) as any[]).some((l) => (l.prompt ?? "").includes("@picky once more")) || null, 30_000, "picky's second turn");
    expect(notes(d, h.id, "heads-up").length).toBe(1);
    expect(notes(d, h.id, "Waiting for it").length).toBe(0);
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
  }, 90_000);

  test("every AI at its limit: the host pauses, @main collects, messages wait, and it wakes after the reset", async () => {
    // Codex is still at its limit (2 hours); @pauser's first Claude turn hits Claude's, back in 12 seconds.
    await teammate(d, { name: "pauser", provider: "claude", providerPicked: false });
    const h = await huddle(d, "Everything out", [{ preset: "pauser", host: true }]);
    const paused = await until(async () => {
      const x = await seat(d, h.id, "pauser");
      return x?.status === "paused" ? x : null;
    }, 40_000, "the pause");
    expect(paused.ai).toMatchObject({ state: "paused", reason: "Claude hit its usage limit" });
    expect(paused.ai.until).toBeString();
    expect(Date.parse(paused.ai.until)).toBeLessThan(Date.now() + 60_000);
    expect(paused.statusReason).toStartWith("Claude hit its usage limit; paused until ");
    expect(await until(() => notes(d, h.id, "@pauser: Claude hit its usage limit, and no other AI can run. Paused until ")[0], 10_000, "the pause note")).toBeTruthy();
    // The host is away: @main runs the huddle meanwhile.
    const moved = await until(() => notes(d, h.id, "@pauser (who ran the huddle) is paused")[0], 10_000, "the host note");
    expect(moved.mentions).toEqual(["main"]);
    // A message for it waits, and the huddle says when it reads it.
    expect((await d.api("POST", `${base}/huddles/${h.id}/messages`, { text: "@pauser please also check the docs" })).status).toBe(201);
    const told = await until(() => notes(d, h.id, "@pauser is paused (Claude hit its usage limit). It reads this at ")[0], 10_000, "the wait note");
    expect(told).toBeTruthy();
    expect((await view(d, h.id)).quiet).toBe(false);
    // The reset: it carries on by itself, back on Claude, and the host runs the huddle again.
    const back = await until(async () => {
      const x = await seat(d, h.id, "pauser");
      return x?.ai?.state === "saved" && x.status !== "paused" ? x : null;
    }, 40_000, "the wake");
    expect(back.ai.now.provider).toBe("claude");
    expect(await until(() => notes(d, h.id, "@pauser: Claude can run again. Back on Claude")[0], 10_000, "the back note")).toBeTruthy();
    expect(await until(() => notes(d, h.id, "@pauser is back and runs the huddle again")[0], 10_000, "the host back note")).toBeTruthy();
    // It read the message that waited.
    await until(() => (readJsonl(d.env.FAKE_ARGS_FILE) as any[]).filter((l) => (l.prompt ?? "").includes("please also check the docs")).length > 0 || null, 30_000, "the waiting message read");
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
  }, 120_000);
});

describe("Claude's budget added back", () => {
  let d: Daemon;
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "ck-seat-resume-"));
    const out = join(dir, "signed-out.json");
    writeFileSync(out, JSON.stringify({ signedOut: true }));
    d = await startDaemon({ env: { FAKE_AGY_STATE: out, FAKE_GROK_STATE: out } });
    await board(d);
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
  }, 30_000);

  test("a seat paused while Claude's budget was spent carries on on Claude once budget is added", async () => {
    await teammate(d, { name: "cxr", provider: "codex", providerPicked: false });
    const h = await huddle(d, "Plain host", [{ preset: "cxr" }, { preset: "reviewer" }], { maxCostUsd: 0.005 });
    await until(async () => ((await view(d, h.id)).claudeCapped ? true : null), 40_000, "claude capped");
    await until(async () => ((await seat(d, h.id, "cxr")).status === "idle" ? true : null), 40_000, "cxr idle");
    // Codex hits its limit (2 hours) while Claude's budget is spent: no AI can run, so it pauses.
    expect((await d.api("POST", `${base}/huddles/${h.id}/messages`, { text: "@cxr LIMIT check again" })).status).toBe(201);
    await until(async () => ((await seat(d, h.id, "cxr"))?.ai?.state === "paused" ? true : null), 40_000, "cxr paused");
    expect((await d.api("POST", `${base}/huddles/${h.id}/resume`, { addBudgetUsd: 5 })).status).toBe(200);
    const on = await until(async () => {
      const p = await seat(d, h.id, "cxr");
      return p?.ai?.state === "fallback" && p.ai.now.provider === "claude" ? p : null;
    }, 20_000, "cxr on Claude after the resume");
    expect(on.status).not.toBe("paused");
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
  }, 150_000);
});

/** Every AI but Claude and Codex signed out, and Claude's sign-in state in a file of its own ("ok", "out" or "bad"). */
function signInEnv(state: string) {
  const dir = mkdtempSync(join(tmpdir(), "ck-seat-signin-"));
  const out = join(dir, "signed-out.json");
  const auth = join(dir, "auth");
  writeFileSync(out, JSON.stringify({ signedOut: true }));
  writeFileSync(auth, state);
  return { auth, env: { FAKE_AUTH_STATE_FILE: auth, FAKE_AGY_STATE: out, FAKE_GROK_STATE: out, FAKE_ENV_KEYS: "CKANBAN_HUDDLE_AGENT,CLAUDE_CONFIG_DIR" } };
}
const signIn = async (d: Daemon) => (await d.api("GET", "/api/claude-signin")).data.status;
const claudeEntry = async (d: Daemon) => (await d.api("GET", "/api/providers")).data.find((p: any) => p.id === "claude");
const gallery = async (d: Daemon) => (await d.api("GET", `${base}/teammate-gallery`)).data;
const claudeRuns = (d: Daemon, hid: string, handle = "") => (existsSync(d.env.FAKE_ARGS_FILE) ? (readJsonl(d.env.FAKE_ARGS_FILE) as any[]) : []).filter((l) => (l.env?.CKANBAN_HUDDLE_AGENT ?? "").startsWith(`${hid}/${handle}`));

describe("Claude installed but signed out", () => {
  let d: Daemon;
  const s = signInEnv("out");
  beforeAll(async () => {
    d = await startDaemon({ env: s.env });
    await board(d);
    await until(async () => ((await signIn(d)).loggedIn === false ? true : null), 30_000, "the sign-in check");
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
  }, 30_000);

  test("the AI list, the gallery, the hand-off and a new huddle all say Claude isn't signed in, and Codex is used", async () => {
    expect(await claudeEntry(d)).toMatchObject({ installed: true, signedIn: false });
    const g = await gallery(d);
    expect(g.ais.find((a: any) => a.id === "claude")).toMatchObject({ canRun: false, ready: false, why: "Claude isn't signed in." });
    expect(g.default).toMatchObject({ provider: "codex", reason: "because this board only has Codex" });
    const t = (await d.api("POST", `${base}/tickets`, { title: "Hand me over", body: "x", provider: "codex" })).data;
    const o = (await d.api("GET", `${base}/tickets/${t.id}/handoff`)).data;
    expect(o.ais.find((a: any) => a.id === "claude")).toMatchObject({ ready: false, why: "Claude isn't signed in." });

    // A gallery teammate starts on Codex, one saved on Claude falls back to it, and no Claude run starts.
    await teammate(d, { name: "onclaude", provider: "claude", providerPicked: false });
    const h = await huddle(d, "Only Codex works", [{ preset: "reviewer" }, { preset: "onclaude" }]);
    const p = await until(async () => {
      const [a, b] = [await seat(d, h.id, "reviewer"), await seat(d, h.id, "onclaude")];
      return a?.status === "idle" && b?.status === "idle" ? { a, b } : null;
    }, 40_000, "both on Codex");
    expect(p.a.ai).toMatchObject({ saved: { provider: "codex" }, now: { provider: "codex" }, state: "saved" });
    expect(p.b.ai).toMatchObject({ saved: { provider: "claude" }, now: { provider: "codex" }, state: "fallback", reason: "Claude isn't signed in" });
    expect(notes(d, h.id, "@onclaude: Claude isn't signed in. On Codex").length).toBe(1);
    expect(claudeRuns(d, h.id)).toEqual([]);
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
  }, 90_000);

  test("signed in again (in Terminal, then Check again): everything says so without a restart", async () => {
    writeFileSync(s.auth, "ok");
    const list = (await d.api("POST", "/api/providers/refresh", {})).data;
    expect(list.find((p: any) => p.id === "claude")).toMatchObject({ installed: true, signedIn: true });
    const g = await gallery(d);
    expect(g.ais.find((a: any) => a.id === "claude")).toMatchObject({ canRun: true, why: null });
    expect(g.default).toMatchObject({ provider: "claude", reason: "because Claude is signed in" });
    // A check that fails says nothing about the sign-in: Claude stays able to run, also right after being signed out.
    writeFileSync(s.auth, "out");
    await d.api("POST", "/api/providers/refresh", {});
    expect((await claudeEntry(d)).signedIn).toBe(false);
    writeFileSync(s.auth, "bad");
    await d.api("POST", "/api/providers/refresh", {});
    expect((await claudeEntry(d)).signedIn).toBeNull();
    expect((await gallery(d)).default.provider).toBe("claude");
  }, 60_000);
});

describe("Claude says it is signed in, but its runs end signed out", () => {
  let d: Daemon;
  const s = signInEnv("ok");
  beforeAll(async () => {
    d = await startDaemon({ env: { ...s.env, FAKE_SIGNED_OUT_AGENT: "locked" } });
    await board(d);
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
  }, 30_000);

  test("the helper goes on on Codex with one note, and Claude isn't tried again and again", async () => {
    // A monitor: its Claude run would stay open after the error, so the board has to end it.
    await teammate(d, { name: "locked", provider: "claude", providerPicked: false, mode: "monitor" });
    const h = await huddle(d, "Sign-in gone", [{ preset: "locked" }]);
    const p = await until(async () => {
      const x = await seat(d, h.id, "locked");
      return x?.ai?.state === "fallback" && x.provider === "codex" && x.status === "idle" ? x : null;
    }, 40_000, "the fallback to Codex");
    expect(p.ai).toMatchObject({ saved: { provider: "claude" }, now: { provider: "codex" }, reason: "Claude isn't signed in" });
    expect((await d.api("POST", `${base}/huddles/${h.id}/messages`, { text: "@locked once more" })).status).toBe(201);
    await until(() => (readJsonl(d.env.FAKE_CODEX_LOG) as any[]).some((l) => /^turn\//.test(l.method ?? "") && JSON.stringify(l.params).includes("@locked once more")) || null, 30_000, "the next turn on Codex");
    expect(claudeRuns(d, h.id, "locked/").length).toBe(1);
    expect(messages(d, h.id).filter((m) => m.kind === "system" && m.text.includes("signed in")).map((m) => m.text)).toEqual([expect.stringMatching(/^@locked: Claude isn't signed in\. On Codex.* for the rest of this huddle\.$/)]);
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
  }, 90_000);
});

describe("several Claude accounts", () => {
  let d: Daemon;
  const s = signInEnv("out");
  beforeAll(async () => {
    // Account A (Claude Code's own, the one new runs use) is signed out; B is signed in.
    d = await startDaemon({
      env: s.env,
      before: ({ home }) => {
        mkdirSync(join(home, "claude-accounts", "b"), { recursive: true });
        writeFileSync(join(home, "claude-accounts", "b", ".fake-auth"), "ok");
        writeFileSync(join(home, "claude-accounts.json"), JSON.stringify({ accounts: [{ id: "default", name: "A" }, { id: "b", name: "B" }], active: "default", chrome: "default", home: "default", auto: true, out: {} }));
      },
    });
    await board(d);
    await until(async () => ((await signIn(d)).loggedIn === false ? true : null), 30_000, "the sign-in check");
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
  }, 30_000);

  test("one signed-in account is enough: Claude can run, and the helper runs on that account", async () => {
    await d.api("POST", "/api/providers/refresh", {});
    expect((await claudeEntry(d)).signedIn).toBe(true);
    expect((await gallery(d)).default.provider).toBe("claude");
    const h = await huddle(d, "On B", [{ preset: "reviewer" }]);
    const run = await until(() => claudeRuns(d, h.id, "reviewer/")[0] ?? null, 30_000, "the helper's run");
    expect(run.env.CLAUDE_CONFIG_DIR).toBe(join(d.home, "claude-accounts", "b"));
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
    // B signed out too: now Claude can't run.
    writeFileSync(join(d.home, "claude-accounts", "b", ".fake-auth"), "out");
    await d.api("POST", "/api/providers/refresh", {});
    expect((await claudeEntry(d)).signedIn).toBe(false);
    expect((await gallery(d)).default.provider).toBe("codex");
  }, 90_000);
});

describe("a teammate pinned to one Claude account", () => {
  // Two accounts, both signed in (B has its own login file); A is Claude in Chrome's. The tests write B's usage mark
  // (`out` in claude-accounts.json) as they need it. The script dir holds the host ticket's run for the wait test.
  let d: Daemon;
  const scripts = mkdtempSync(join(tmpdir(), "ck-seat-acct-"));
  const accounts = (out: Record<string, number>) =>
    writeFileSync(join(d.home, "claude-accounts.json"), JSON.stringify({ accounts: [{ id: "default", name: "A" }, { id: "b", name: "B" }], active: "default", chrome: "default", home: "default", auto: true, out }));
  beforeAll(async () => {
    d = await startDaemon({
      env: { FAKE_ENV_KEYS: "CKANBAN_HUDDLE_AGENT,CLAUDE_CONFIG_DIR", FAKE_SCRIPT_DIR: scripts },
      before: ({ home }) => {
        mkdirSync(join(home, "claude-accounts", "b"), { recursive: true });
        writeFileSync(join(home, "claude-accounts", "b", ".credentials.json"), "{}");
        writeFileSync(join(home, "claude-accounts.json"), JSON.stringify({ accounts: [{ id: "default", name: "A" }, { id: "b", name: "B" }], active: "default", chrome: "default", home: "default", auto: true, out: {} }));
      },
    });
    await board(d);
  }, 60_000);
  afterAll(async () => {
    await d?.stop();
  }, 30_000);

  const onB = () => join(d.home, "claude-accounts", "b");

  test("the account is saved with a Claude teammate, checked, and cleared when the AI moves off Claude", async () => {
    const t = await teammate(d, { name: "onb", provider: "claude", account: "b" });
    expect(t.account).toBe("b");
    const list = (await d.api("GET", `${base}/huddle-presets`)).data as any[];
    expect(list.find((p) => p.name === "onb").account).toBe("b");
    // A teammate that picked none (and one saved before the field existed) reads as null: any account.
    await teammate(d, { name: "anyacct", provider: "claude" });
    expect(((await d.api("GET", `${base}/huddle-presets`)).data as any[]).find((p) => p.name === "anyacct").account).toBeNull();
    const unknown = await d.api("POST", `${base}/huddle-presets`, { name: "onz", prompt: "x", provider: "claude", account: "z" });
    expect(unknown.status).toBe(400);
    expect(unknown.data.error).toBe('There is no Claude account "z". Use default (A), b (B), or leave account empty for either account.');
    const codex = await d.api("POST", `${base}/huddle-presets`, { name: "cxb", prompt: "x", provider: "codex", account: "b" });
    expect(codex.status).toBe(400);
    expect(codex.data.error).toBe("An account can only be picked for Claude: leave account empty for Codex.");
    // Moved to Codex: the account goes.
    await teammate(d, { name: "moving", provider: "claude", account: "b" });
    const moved = await teammate(d, { name: "moving", provider: "codex" });
    expect(moved.account).toBeNull();
    const file = JSON.parse(readFileSync(join(d.home, "profiles", SLUG, "huddle-presets.json"), "utf8")) as any[];
    expect(file.find((p) => p.name === "moving").account).toBeUndefined();
    expect(file.find((p) => p.name === "onb").account).toBe("b");
    // The gallery's new teammates pick none.
    const g = (await d.api("GET", `${base}/teammate-gallery`)).data;
    expect(g.entries[0].account).toBeNull();
  }, 30_000);

  test("a helper runs on its teammate's account, without Claude in Chrome off Chrome's account; the people list says which", async () => {
    const h = await huddle(d, "Pinned to B", [{ preset: "onb" }, { preset: "anyacct" }]);
    const run = await until(() => claudeRuns(d, h.id, "onb/")[0] ?? null, 30_000, "@onb's run");
    expect(run.env.CLAUDE_CONFIG_DIR).toBe(onB());
    const other = await until(() => claudeRuns(d, h.id, "anyacct/")[0] ?? null, 30_000, "@anyacct's run");
    expect(other.env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
    // Account B isn't Chrome's: no Claude in Chrome for that run.
    expect(run.args).toContain("--no-chrome");
    const p = await until(async () => {
      const x = await seat(d, h.id, "onb");
      return x?.account === "b" ? x : null;
    }, 20_000, "@onb's account on the roster");
    expect(p.ai.saved.account).toBe("b");
    expect(p.ai.now.account).toBe("b");
    const any = await until(async () => {
      const x = await seat(d, h.id, "anyacct");
      return x?.account ? x : null;
    }, 20_000, "@anyacct's account on the roster");
    expect(any.account).toBe("default");
    expect(any.ai.saved.account).toBeNull();
    const main = (await view(d, h.id)).participants.find((x: any) => x.kind === "ticket-main");
    if (main) expect("account" in main).toBe(true);
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
  }, 60_000);

  test("account B out for hours: on account A at once for the rest of the huddle, with one note", async () => {
    accounts({ b: Date.now() + 3 * 3_600_000 });
    const h = await huddle(d, "B is out", [{ preset: "onb" }]);
    const run = await until(() => claudeRuns(d, h.id, "onb/")[0] ?? null, 30_000, "@onb's run");
    expect(run.env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
    const note = await until(() => notes(d, h.id, "@onb: Claude account B hit its usage limit. On account A for the rest of this huddle.")[0], 10_000, "the move note");
    expect(note).toBeTruthy();
    const p = await until(async () => {
      const x = await seat(d, h.id, "onb");
      return x?.account === "default" && x.status !== "working" ? x : null;
    }, 20_000, "@onb on A");
    expect(p.ai).toMatchObject({ state: "fallback", saved: { account: "b" }, now: { account: "default" }, line: "Claude account B hit its usage limit. On account A for the rest of this huddle." });
    // B is back: the seat stays on A, and says nothing more.
    accounts({});
    expect((await d.api("POST", `${base}/huddles/${h.id}/messages`, { text: "@onb one more look please" })).status).toBe(201);
    const second = await until(() => claudeRuns(d, h.id, "onb/").filter((r) => (r.prompt ?? "").includes("one more look"))[0] ?? null, 30_000, "@onb's next run");
    expect(second.env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
    expect(notes(d, h.id, "Claude account B").length).toBe(1);
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
  }, 60_000);

  test("account B back within 30 minutes while the huddle has work going on: the seat waits for it", async () => {
    // The host ticket's own run keeps going (it waits for a file), so a wait doesn't stall the huddle.
    const hold = join(scripts, "release");
    writeFileSync(join(scripts, "hold.json"), JSON.stringify([{ waitFile: hold }]));
    const t = (await d.api("POST", `${base}/tickets`, { title: "Hold [fake:hold]", body: "Host [fake:hold].", status: "ready", mode: "auto" })).data;
    await until(async () => ((await d.api("GET", `${base}/tickets/${t.id}`)).data.status === "in_progress" && existsSync(join(scripts, "hold.runs.jsonl")) ? true : null), 30_000, "the host's run");
    accounts({ b: Date.now() + 10 * 60_000 });
    const r = await d.api("POST", `${base}/huddles`, { ticketId: t.id, roster: [{ preset: "onb" }] });
    expect(r.status).toBe(201);
    const h = r.data;
    const p = await until(async () => {
      const x = await seat(d, h.id, "onb");
      return x?.status === "paused" ? x : null;
    }, 30_000, "the wait");
    expect(p.ai).toMatchObject({ state: "waiting", reason: "Claude account B hit its usage limit" });
    expect(await until(() => notes(d, h.id, "@onb: Claude account B hit its usage limit. Waiting for it until ")[0], 10_000, "the wait note")).toBeTruthy();
    expect(claudeRuns(d, h.id, "onb/").length).toBe(0);
    expect(notes(d, h.id, "for the rest of this huddle").length).toBe(0);
    expect((await d.api("POST", `${base}/huddles/${h.id}/close`, {})).status).toBe(200);
    writeFileSync(hold, "done");
    accounts({});
  }, 60_000);
});
