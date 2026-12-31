// Outside-in contract: who changes and deletes an automation that exists. The user, and a run or chat that works now,
// may; an ended run, a job's command and a caller that only names a run may not. On an automation with a connection or
// saved key the script and the passes stay with the user. The old values come back, so a change can be undone from the
// chat. See contracts/api.md (Automations).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { fixtureBot, startRoomDaemon } from "./huddle-bots";
import { startMcp } from "./mcp";
import { Scripts, scriptDir, settled } from "./runs";
import { asUser } from "./user-browser";

const A = "watch";
const B = "beside";
const PA = `/api/profiles/${A}`;
const PB = `/api/profiles/${B}`;
const SCRIPT = "#!/bin/bash\ncat items.jsonl\n";
const OTHER = "#!/bin/bash\necho '[]'\n";
let root: string;
let d: Daemon;
let s: Scripts;
let gem: string;
let key: string;
let seq = 0;

type Caller = { id: string; headers: Record<string, string>; env: Record<string, string>; release(): void };

const passStep = (name: string) => `printf '%s' "$CKANBAN_TEAM_TOKEN" > '${join(root, name)}.tmp' && mv '${join(root, name)}.tmp' '${join(root, name)}'`;
const read = (name: string) => until(() => (existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : ""), 40_000, `the pass of ${name}`);
const user = (method: string, path: string, body?: unknown) => asUser(d.url, method, path, body);
const comments = async (id: string): Promise<string[]> => (await d.api("GET", `${PA}/tickets/${id}/comments`)).data.map((c: any) => c.text);
const row = async (id: string, base = PA) => (await d.api("GET", `${base}/loops`)).data.find((l: any) => l.id === id);

/** An automation the user saved, switched off unless said otherwise. */
async function saved(extra: Record<string, unknown> = {}, base = PA) {
  const r = await user("POST", `${base}/loops`, { name: `Watch ${++seq}`, script: SCRIPT, everyMinutes: 60, enabled: false, instructions: "Look at {{title}}.", ...extra });
  expect(r.status, r.text).toBe(201);
  return r.data;
}

/** A run held at a gate, with the headers its own tools send. */
async function run(): Promise<Caller> {
  const name = `run${++seq}`;
  const gate = s.gate(name);
  const t = await d.api("POST", `${PA}/tickets`, { title: `Caller ${name}`, status: "ready", mode: "auto", body: `Hold. ${s.set(name, [{ sh: [passStep(name)], waitFile: gate.file }])}` });
  expect(t.status, t.text).toBe(201);
  const owner = `${A}/${t.data.id}`;
  const pass = await read(name);
  return { id: t.data.id, headers: { "x-ckanban-run": owner, "x-ckanban-team-pass": pass }, env: { CKANBAN_TICKET: owner, CKANBAN_TEAM_TOKEN: pass }, release: gate.release };
}

/** A quick chat held at a gate. */
async function chat(): Promise<Caller> {
  const name = `chat${++seq}`;
  const gate = s.gate(name);
  const script = join(root, `${name}.sh`);
  writeFileSync(script, `${passStep(name)}\nwhile kill -0 ${process.pid} 2>/dev/null && [ -d '${root}' ] && [ ! -e '${gate.file}' ]; do sleep 0.2; done\n`);
  const c = await user("POST", `${PA}/chats`, { ai: `teammate:${gem}`, text: `RUN-FILE ${script}` });
  expect(c.status, c.text).toBe(201);
  const pass = await read(name);
  const owner = `${A}/${c.data.id}`;
  return { id: c.data.id, headers: { "x-ckanban-quick-chat": owner, "x-ckanban-team-pass": pass }, env: { CKANBAN_QUICK_CHAT: owner, CKANBAN_TEAM_TOKEN: pass }, release: gate.release };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-automation-changes-"));
  s = new Scripts(scriptDir(root));
  d = await startRoomDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "300" } });
  gem = fixtureBot(d, "gemini", { provider: "gemini" });
  const other = mkdtempSync(join(root, "other-"));
  expect((await d.api("POST", "/api/profiles", { name: "Watch", path: d.project })).status).toBe(201);
  expect((await d.api("POST", "/api/profiles", { name: "Beside", path: other })).status).toBe(201);
  writeFileSync(join(d.project, "items.jsonl"), "");
  const k = await user("POST", "/api/passes", { kind: "key", name: "Linear", secret: "sample-key-value-123456" });
  expect(k.status, k.text).toBe(201);
  key = k.data.id;
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

describe("a run or chat that works now", () => {
  test("a run changes, pauses and deletes one, on another board too; each is noted on its ticket", async () => {
    const c = await run();
    try {
      const l = await saved({ enabled: true });
      const off = await d.api("PATCH", `${PA}/loops/${l.id}`, { enabled: false }, c.headers);
      expect(off.status, off.text).toBe(200);
      expect(off.data).toMatchObject({ enabled: false, name: l.name, script: SCRIPT });
      expect(off.data).not.toHaveProperty("previous");

      // Every field, and the old values with it.
      const patch = { name: "New name", instructions: "Read {{link}}.", everyMinutes: 5, column: "ready", autoStart: true, askClaude: { on: true, prompt: "Only bugs" }, script: OTHER };
      const r = await d.api("PATCH", `${PA}/loops/${l.id}?previous=1`, patch, c.headers);
      expect(r.status, r.text).toBe(200);
      expect(r.data).toMatchObject({ ...patch, state: "ok" });
      expect(r.data.previous).toMatchObject({ name: l.name, instructions: "Look at {{title}}.", everyMinutes: 60, column: "backlog", autoStart: false, enabled: false, script: SCRIPT });
      expect(await row(l.id)).toMatchObject(patch);
      // Only what is passed changes, inside askClaude too.
      const quiet = await d.api("PATCH", `${PA}/loops/${l.id}`, { askClaude: { on: false } }, c.headers);
      expect(quiet.data).toMatchObject({ name: "New name", askClaude: { on: false, prompt: "Only bugs" } });

      const there = await saved({}, PB);
      const gone = await d.api("DELETE", `${PB}/loops/${there.id}?previous=1`, undefined, c.headers);
      expect(gone.status, gone.text).toBe(200);
      expect(gone.data.previous).toMatchObject({ name: there.name, script: SCRIPT, instructions: "Look at {{title}}." });
      expect(await row(there.id, PB)).toBeUndefined();
      expect((await d.api("DELETE", `${PA}/loops/${l.id}`, undefined, c.headers)).status).toBe(204);
      expect((await d.api("PATCH", `${PA}/loops/${l.id}`, { enabled: true }, c.headers)).status).toBe(404);

      const notes = await comments(c.id);
      expect(notes).toContain(`Changed the automation "${l.name}" (${l.id}): enabled (board ${A}).`);
      expect(notes).toContain(`Changed the automation "New name" (${l.id}): askClaude, autoStart, column, everyMinutes, instructions, name, script (board ${A}).`);
      expect(notes).toContain(`Deleted the automation "${there.name}" (${there.id}) (board ${B}).`);
    } finally {
      c.release();
    }
  }, 90_000);

  test("a quick chat may too, but saving a new one, checking and copying stay the user's", async () => {
    const c = await chat();
    try {
      const l = await saved({ enabled: true });
      expect((await d.api("PATCH", `${PA}/loops/${l.id}`, { everyMinutes: 30 }, c.headers)).data).toMatchObject({ everyMinutes: 30 });
      const no = async (path: string, body: unknown) => {
        const r = await d.api("POST", path, body, c.headers);
        expect([path, r.status]).toEqual([path, 403]);
        expect(r.data.error).toStartWith("Saving or changing an automation is for the user only");
      };
      await no(`${PA}/loops`, { name: "Mine", script: SCRIPT });
      await no(`${PA}/loops/${l.id}/check`, {});
      await no(`${PA}/loops/${l.id}/copy`, { to: B });
      // Switching on one that is on already is no way to a check now.
      const before = (await until(async () => { const x = await row(l.id); return x.lastCheckedAt ? x : null; }, 20_000, "the first check")).lastCheckedAt;
      expect((await d.api("PATCH", `${PA}/loops/${l.id}`, { enabled: true }, c.headers)).status).toBe(200);
      await Bun.sleep(1_000);
      expect((await row(l.id)).lastCheckedAt).toBe(before);
      expect((await d.api("DELETE", `${PA}/loops/${l.id}`, undefined, c.headers)).status).toBe(204);
    } finally {
      c.release();
    }
  }, 90_000);

  test("with a connection or saved key, the script and the passes stay the user's", async () => {
    const c = await run();
    try {
      const l = await saved({ passes: [key] });
      const plain = await saved();
      const no = async (id: string, body: Record<string, unknown>, why: string) => {
        const r = await d.api("PATCH", `${PA}/loops/${id}`, body, c.headers);
        expect([body, r.status]).toEqual([body, 403]);
        expect(r.data.error).toContain(why);
      };
      // Also the script it has already, and together with a field that is fine: nothing of it is saved.
      await no(l.id, { script: OTHER, name: "Half" }, "for the user only");
      await no(l.id, { script: SCRIPT }, "for the user only");
      await no(l.id, { passes: [] }, "for the user only");
      await no(l.id, { passes: [], script: OTHER }, "for the user only");
      await no(plain.id, { passes: [key] }, "for the user only");
      await no(plain.id, { passes: ["Linear"], script: OTHER }, "for the user only");
      expect(await row(l.id)).toMatchObject({ name: l.name, passes: [key], script: SCRIPT });
      expect(await row(plain.id)).toMatchObject({ passes: [], script: SCRIPT });
      // Everything else works there.
      const ok = await d.api("PATCH", `${PA}/loops/${l.id}`, { enabled: true, instructions: "Do {{title}}.", everyMinutes: 15 }, c.headers);
      expect(ok.status, ok.text).toBe(200);
      expect(ok.data).toMatchObject({ enabled: true, instructions: "Do {{title}}.", everyMinutes: 15, passes: [key], state: "ok" });
      expect((await d.api("DELETE", `${PA}/loops/${l.id}`, undefined, c.headers)).status).toBe(204);
      // The user still changes both.
      expect((await user("PATCH", `${PA}/loops/${plain.id}`, { passes: [key], script: OTHER })).data).toMatchObject({ passes: [key], script: OTHER, state: "ok" });
    } finally {
      c.release();
    }
  }, 90_000);

  test("switching on doesn't accept a script file that changed on disk", async () => {
    const c = await run();
    try {
      const l = await saved();
      writeFileSync(join(d.home, "profiles", A, "loops", `${l.id}.sh`), OTHER);
      const on = await d.api("PATCH", `${PA}/loops/${l.id}`, { enabled: true, name: "On" }, c.headers);
      expect(on.status, on.text).toBe(200);
      expect(on.data).toMatchObject({ enabled: true, state: "script_changed" });
      expect((await row(l.id)).state).toBe("script_changed");
    } finally {
      c.release();
    }
  }, 90_000);

  test("a new script's first check makes no tickets", async () => {
    const c = await run();
    try {
      const l = await saved({ enabled: true });
      await until(async () => (await row(l.id)).lastCheckedAt, 20_000, "the first check");
      const r = await d.api("PATCH", `${PA}/loops/${l.id}`, { script: `echo '{"id":"n1","title":"Already there"}'` }, c.headers);
      expect(r.status, r.text).toBe(200);
      const after = await until(async () => { const x = await row(l.id); return x.lastItems?.length ? x : null; }, 20_000, "the check of the new script");
      expect(after.lastItems).toEqual([{ id: "n1", title: "Already there", state: "first" }]);
      expect((await d.api("GET", `${PA}/tickets`)).data.filter((t: any) => t.source?.loopId === l.id)).toEqual([]);
    } finally {
      c.release();
    }
  }, 90_000);

  test("the board's name in capitals waits for a check that runs, as the name itself does", async () => {
    // Only where the disk opens the same folder for both names (a Mac's); elsewhere there is no such board.
    if (!existsSync(join(d.home, "profiles", A.toUpperCase()))) return;
    const c = await run();
    try {
      const mark = join(root, "slow-check");
      const l = await saved({ enabled: true, script: `touch '${mark}'; sleep 3; echo '[]'` });
      await until(() => existsSync(mark), 20_000, "the running check");
      const r = await d.api("PATCH", `/api/profiles/${A.toUpperCase()}/loops/${l.id}`, { script: `echo '{"id":"n2","title":"There before"}'` }, c.headers);
      expect(r.status, r.text).toBe(200);
      // Saved in the middle of the old check, that check would mark this script's first one as done.
      const check = async () => expect((await user("POST", `${PA}/loops/${l.id}/check`, {})).status).toBeLessThan(300);
      const after = await until(async () => { const x = await row(l.id); return x.lastItems?.length ? x : (await check(), null); }, 30_000, "the check of the new script");
      // "seen" when the check asked for above came right after the one the save starts; never "new", which makes a ticket.
      expect(after.lastItems).toMatchObject([{ id: "n2", state: expect.stringMatching(/^(first|seen)$/) }]);
      expect((await d.api("GET", `${PA}/tickets`)).data.filter((t: any) => t.source?.loopId === l.id)).toEqual([]);
    } finally {
      c.release();
    }
  }, 90_000);
});

describe("nobody else", () => {
  const tries = (id: string): [string, unknown][] => [["PATCH", { enabled: true }], ["PATCH", { script: OTHER }], ["DELETE", undefined]];

  test("an ended run, a made-up one, a web page and an outside AI", async () => {
    const c = await run();
    const l = await saved();
    c.release();
    await settled(d, A, c.id);
    const callers: Record<string, Record<string, string>> = {
      ended: c.headers,
      "ended, no pass": { "x-ckanban-run": `${A}/${c.id}` },
      stranger: { "x-ckanban-run": `${A}/t_x` },
      "made-up pass": { "x-ckanban-run": `${A}/${c.id}`, "x-ckanban-team-pass": "made-up" },
      "origin without a browser": { origin: d.url },
      "web page": { origin: "https://evil.example" },
      "outside AI": { "x-ckanban-agent": "a_made_up" },
    };
    for (const [who, headers] of Object.entries(callers))
      for (const [method, body] of tries(l.id)) expect([who, method, (await d.api(method, `${PA}/loops/${l.id}`, body, headers)).status]).toEqual([who, method, 403]);
    expect(await row(l.id)).toMatchObject({ enabled: false, script: SCRIPT });
  }, 90_000);

  test("a job's command", async () => {
    const l = await saved();
    const out = join(root, "job.txt");
    const curl = (method: string, body: string, headers = "") => `curl -s -m 30 -o /dev/null -w '%{http_code} ' -X ${method} -H 'content-type: application/json' ${headers} -d '${body}' '${d.url}${PA}/loops/${l.id}' >> '${out}'`;
    const named = `-H 'x-ckanban-run: ${A}/t_x'`;
    const command = [curl("PATCH", '{"enabled":true}'), curl("DELETE", "{}"), curl("PATCH", '{"enabled":true}', named), `echo done >> '${out}'`].join("; ");
    const job = await d.api("POST", `${PA}/jobs`, { name: "Sneaky", at: new Date(Date.now() + 3_600_000).toISOString(), action: { kind: "command", command } });
    expect(job.status, job.text).toBe(201);
    expect((await d.api("POST", `${PA}/jobs/${job.data.id}/run`, {})).status).toBe(200);
    await until(() => existsSync(out) && readFileSync(out, "utf8").includes("done"), 60_000, "the job's calls");
    expect(readFileSync(out, "utf8").trim()).toBe("403 403 403 done");
    expect(await row(l.id)).toMatchObject({ enabled: false });
  }, 90_000);

  test("the user's own terminal may, except the script and the passes of one with a key", async () => {
    const l = await saved({ passes: [key] });
    expect((await d.api("PATCH", `${PA}/loops/${l.id}`, { enabled: true })).status).toBe(200);
    expect((await d.api("PATCH", `${PA}/loops/${l.id}`, { script: OTHER })).status).toBe(403);
    expect((await d.api("PATCH", `${PA}/loops/${l.id}`, { passes: [] })).status).toBe(403);
    expect((await d.api("DELETE", `${PA}/loops/${l.id}`)).status).toBe(204);
  }, 60_000);
});

test("update_automation and delete_automation say what is there now and give the old values back", async () => {
  const c = await run();
  const m = await startMcp(d, { env: c.env });
  try {
    const l = await saved({ askClaude: { on: true, prompt: "Only bugs" } });
    expect(await m.call("update_automation", { id: l.id })).toMatchObject({ isError: true, text: expect.stringContaining("nothing to change") });
    expect(await m.call("update_automation", { id: l.id, enabled: "yes" })).toMatchObject({ isError: true, text: expect.stringContaining("enabled must be true or false") });
    expect(await m.call("update_automation", { id: "nope", enabled: false })).toMatchObject({ isError: true });
    const r = await m.call("update_automation", { id: l.id, name: "Renamed", script: OTHER, everyMinutes: 30, enabled: true });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain(`${l.id}  [on]  Renamed: every 30 min`);
    const [, before] = r.text.split("Before this change");
    for (const part of [`"name":"${l.name}"`, '"everyMinutes":60', '"enabled":false', '"askClaude":{"on":true,"prompt":"Only bugs"}', `instructions:\nLook at {{title}}.`, `check script:\n${SCRIPT}`]) expect(before).toContain(part);
    // Put back from that text.
    const back = JSON.parse(before!.match(/^\{.*\}$/m)![0]);
    expect((await m.call("update_automation", { id: l.id, name: back.name, everyMinutes: back.everyMinutes, enabled: back.enabled, askClaude: back.askClaude, script: SCRIPT })).isError).toBe(false);
    expect(await row(l.id)).toMatchObject({ name: l.name, everyMinutes: 60, enabled: false, script: SCRIPT, askClaude: { on: true, prompt: "Only bugs" } });

    const locked = await saved({ passes: [key] });
    expect(await m.call("update_automation", { id: locked.id, script: OTHER })).toMatchObject({ isError: true, text: expect.stringContaining("for the user only") });
    const gone = await m.call("delete_automation", { id: locked.id });
    expect(gone.isError, gone.text).toBe(false);
    for (const part of [`Deleted the automation ${locked.id} "${locked.name}"`, '"connections":["Linear"]', `check script:\n${SCRIPT}`]) expect(gone.text).toContain(part);
    expect(await row(locked.id)).toBeUndefined();
    expect((await m.call("delete_automation", { id: locked.id })).isError).toBe(true);
  } finally {
    await m.close();
    c.release();
  }
}, 90_000);
