// Owner requests go through the isolated daemon's phone listener, using the
// same forwarder fixture as the browser-only controls.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { defaultId, startRoomDaemon as startDaemon } from "./huddle-bots";
import { phone, writeRemoteJson } from "./phone";
import { Scripts, scriptDir, startedFeature, sessionSaved, settled, view } from "./runs";

const base = "/api/profiles/request";
const force = "Force restart the board now";
const conditional = force + " only if no huddle is running";
const command = (text = force) => ({ text, typed: true, restartEligible: true, requestId: crypto.randomUUID() });
const ui = (d: Daemon, path: string, body: object, headers = {}) =>
  phone(d, "POST", path, body, { "x-ckanban-source": "ui", ...headers });
const state = async (d: Daemon) => (await d.api("GET", "/api/restart")).data;
async function setup(d: Daemon) {
  writeRemoteJson(d.home, true);
  expect((await d.api("POST", "/api/profiles", { name: "Request", path: d.project })).status).toBe(201);
  return (await d.api("POST", base + "/tickets", { title: "Ask", body: "" })).data.id;
}
async function replace(d: Daemon) {
  const pid = d.pid;
  expect(await d.exited()).toBe(0);
  await d.respawn();
  expect(d.pid).not.toBe(pid);
}
async function confirmed(d: Daemon, chat: string) {
  const page = await d.api("GET", chat + "/conversation");
  expect(page.data.entries.filter((x: any) => x.text === "The board restarted and is back online.")).toHaveLength(1);
}

test("one direct request interrupts active work, resumes it and confirms once", async () => {
  const root = mkdtempSync(join(tmpdir(), "ck-chat-restart-"));
  const s = new Scripts(scriptDir(root));
  const d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  try {
    const id = await setup(d);
    const chat = base + "/tickets/" + id;
    const parent = await startedFeature(d, "request");
    const made = await d.api("POST", base + "/tickets", {
      title: "Working", partOf: parent, status: "ready", mode: "auto",
      body: "Do " + s.set("cut", [{ waitFile: join(s.dir, "never") }, { summary: "Finished after restart." }]),
    });
    expect(made.status).toBe(201);
    const work = made.data;
    await until(() => s.runs("cut").length === 1, 60000, "work started");
    const session = (await view(d, "request", work.id)).sessionId;
    await sessionSaved(d, s.runs("cut")[0].cwd, session, 60000);
    const body = command();
    const send = () => ui(d, chat + "/chat", body);
    expect((await d.api("POST", chat + "/chat", body, { "x-ckanban-source": "ui" })).status).toBe(403);
    expect((await ui(d, chat + "/chat", body, { "x-ckanban-source": "outside" })).status).toBe(403);
    expect((await ui(d, chat + "/chat", body, { "x-ckanban-run": "request/" + id })).status).toBe(403);
    expect((await ui(d, chat + "/chat", { text: force, typed: true, restartEligible: true })).status).toBe(400);
    expect((await state(d)).mode).toBeNull();
    expect((await Promise.all([send(), send()])).map(r => r.status).sort()).toEqual([202, 409]);
    await replace(d);
    expect((await send()).status).toBe(409);
    await confirmed(d, chat);
    const done = await settled(d, "request", work.id, x => x.status === "review", 60000);
    expect(done.outcome).toBe("done");
    expect(s.runs("cut")).toHaveLength(2);
    const args = s.runs("cut")[1].args;
    expect(args[args.indexOf("--resume") + 1]).toBe(session);
    await confirmed(d, chat);
    expect((await state(d)).mode).toBeNull();
  } finally {
    await d.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 120000);

test("a live huddle elsewhere blocks and consumes the condition, stopped allows a fresh quick chat", async () => {
  const d = await startDaemon();
  try {
    const id = await setup(d);
    const path = base + "/tickets/" + id + "/chat";
    const other = "/api/profiles/other";
    const folder = join(d.project, "other");
    mkdirSync(folder);
    await d.api("POST", "/api/profiles", { name: "Other", path: folder });
    const host = (await d.api("POST", other + "/tickets", { title: "Discussion", body: "" })).data.id;
    await d.api("POST", other + "/huddle-presets", { name: "reader", prompt: "Read.", provider: "claude" });
    const h = await d.api("POST", other + "/huddles", { ticketId: host, roster: [{ botId: defaultId, role: "Reader", prompt: "Read." }], topic: "Check" });
    expect(h.status).toBe(201);
    const body = command(conditional);
    const blocked = await ui(d, path, body);
    expect(blocked.status).toBe(409);
    expect(blocked.text).toContain(h.data.id);
    expect(blocked.text).toContain("other");
    expect((await ui(d, path, { ...body, text: force })).status).toBe(409);
    expect((await d.api("POST", other + "/huddles/" + h.data.id + "/stop", {})).data.status).toBe("stopped");
    expect((await ui(d, path, body)).status).toBe(409);
    expect((await state(d)).mode).toBeNull();
    const bad = join(d.home, "profiles", "other", "huddles", "h_bad.json");
    writeFileSync(bad, "{");
    expect((await ui(d, path, command(conditional))).text).toContain("Could not verify");
    rmSync(bad);
    expect((await ui(d, path, command(force + " only if the tests pass"))).status).toBe(400);
    expect((await state(d)).mode).toBeNull();
    const request = command(conditional);
    const quick = await ui(d, base + "/chats", request);
    expect(quick.status, quick.text).toBe(201);
    await replace(d);
    const chat = base + "/chats/" + quick.data.id;
    await confirmed(d, chat);
    expect((await ui(d, chat + "/messages", request)).status).toBe(409);
    expect((await state(d)).mode).toBeNull();
    expect((await d.api("POST", "/api/restart/now", {})).status).toBe(403);
    expect((await phone(d, "POST", "/api/restart/now", {})).status).toBe(200);
    await replace(d);
    await confirmed(d, chat);
  } finally {
    await d.stop();
  }
}, 120000);

test("unsupported conditions spend the request for every command spelling", async () => {
  const d = await startDaemon();
  try {
    const path = base + "/tickets/" + await setup(d) + "/chat";
    for (const prefix of ["Please force restart", "force-restart", "Force restart board now",
      "Please force-restart the ckanban now", "restart board now", "Please restart the board now",
      "Restart ckanban now", "restart the ckanban now"]) {
      const body = command(prefix + " if tests pass");
      expect((await ui(d, path, body)).status, prefix).toBe(400);
      expect((await ui(d, path, { ...body, text: force })).status, prefix).toBe(409);
    }
    expect((await state(d)).mode).toBeNull();
  } finally {
    await d.stop();
  }
}, 60000);

test("blocked quick chats keep their retry after failed storage and daemon replacement", async () => {
  const d = await startDaemon();
  try {
    await setup(d);
    const dir = join(d.home, "profiles", "request", "chats");
    mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const error = "Every account is out of usage";
    const retry = { error, accountBlock: { error, ai: "claude", code: "account-out", unsent: "Finish this",
      until: new Date(Date.now() + 3600000).toISOString(), offer: null } };
    for (const id of ["aaa1", "bbb2"]) {
      writeFileSync(join(dir, id + ".json"), JSON.stringify({ id, sessionId: crypto.randomUUID(), title: null,
        createdAt: at, updatedAt: at, firstMessage: "Hello", started: true, ticketId: null, ...retry }));
    }
    const failed = base + "/chats/aaa1";
    const other = base + "/chats/bbb2";
    mkdirSync(join(dir, "aaa1.restarts.json"));
    const body = command();
    expect((await ui(d, failed + "/messages", body)).status).toBe(500);
    expect((await state(d)).mode).toBeNull();
    expect((await d.api("GET", failed)).data).toMatchObject(retry);
    expect((await ui(d, other + "/messages", body)).status).toBe(409);
    const accepted = command();
    const response = await ui(d, other + "/messages", accepted);
    expect(response.status).toBe(200);
    expect(response.data).toMatchObject(retry);
    await replace(d);
    for (const path of [failed, other]) expect((await d.api("GET", path)).data).toMatchObject(retry);
    await confirmed(d, other);
    expect((await ui(d, other + "/messages", accepted)).status).toBe(409);
  } finally {
    await d.stop();
  }
}, 60000);
