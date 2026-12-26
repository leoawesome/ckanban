import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon, until } from "./daemon";
import { phone, writeRemoteJson } from "./phone";

test("floating choices follow IDs across boards and missing owners cannot send", async () => {
  const d = await startDaemon({ env: { FAKE_TRANSCRIPT: "1" } });
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30_000, "fresh registry");
    writeRemoteJson(d.home, true);
    for (const name of ["red", "blue"]) {
      const path = join(d.project, name);
      mkdirSync(path);
      expect((await d.api("POST", "/api/profiles", { name, path })).status).toBe(201);
    }
    const base = "/api/profiles/red";
    const post = async (path: string, body: object) => {
      const r = await d.api("POST", base + path, body);
      expect(r.status, r.text).toBeLessThan(300);
      return r.data;
    };
    const create = async (name: string, provider: string) =>
      "teammate:" + (await post("/teammates/create", { name, provider, scope: "global" })).teammate.name;
    const editor = "teammate:" + (await post("/teammates/first", { ai: "claude", name: "Editor" })).default;
    const reviewer = await create("reviewer", "claude");
    const url = "/api/floating-ais?profile=";
    const list = async (slug: string) => (await d.api("GET", url + slug)).data.ais.map((a: any) => [a.id, a.floating]);
    expect(await list("missing")).toEqual([]);
    // Nothing saved yet: only the first teammate floats, on every board.
    for (const b of ["red", "blue"]) expect(Object.fromEntries(await list(b))).toEqual({ [editor]: true, [reviewer]: false });
    expect((await phone(d, "PUT", url + "red", { expected: await list("red"), on: [], order: [reviewer, editor] })).status).toBe(200);
    const grok = await create("grok", "grok");
    expect(await list("blue")).toEqual([[reviewer, false], [editor, false], [grok, false]]);
    expect((await phone(d, "PUT", url + "blue", { expected: await list("blue"), on: [grok] })).status).toBe(200);
    expect(await list("red")).toEqual([[reviewer, false], [editor, false], [grok, true]]);
    expect((await phone(d, "PUT", url + "blue", { expected: await list("blue"), on: [] })).status).toBe(200);
    expect(await list("red")).toEqual([[reviewer, false], [editor, false], [grok, false]]);
    expect((await phone(d, "PUT", url + "red", { expected: await list("red"), on: ["claude"] })).status).toBe(400);

    const chats = base + "/chats";
    const chat = await phone(d, "POST", chats, { ai: reviewer, text: "Review" });
    expect(chat.status).toBe(201);
    const path = chats + "/" + chat.data.id;
    await until(async () => !(await d.api("GET", path)).data.running, 20000, "reply");
    const manage = async (action: string, more = {}) => post("/teammates/manage", {
      action, scope: "global", name: reviewer.slice(9), revision: (await d.api("GET", base + "/teammates")).data.coreRevision, ...more,
    });
    await manage("rename", { newName: "checker" });
    const filtered = async (face: string) => (await d.api("GET", chats + "?limit=10&ai=" + encodeURIComponent(face))).data.chats;
    expect(await filtered(editor)).toEqual([]);
    expect(await filtered(reviewer)).toMatchObject([{ id: chat.data.id, face: reviewer }]);
    expect((await d.api("GET", chats + "?ai=claude")).status).toBe(400);
    expect((await phone(d, "PATCH", path, { ai: "claude" })).status).toBe(400);
    const home = base + "/bot-homes/" + reviewer.slice(9);
    const { revision, profile } = (await phone(d, "POST", home, {})).data;
    const edit = { revision, profile: { ...profile, agent: { provider: "codex", model: null, effort: null } } };
    const confirm = (await phone(d, "POST", home + "/preview", edit)).data;
    expect((await phone(d, "POST", home + "/save", { ...edit, confirm })).status).toBe(200);
    d.kill();
    await d.exited();
    const now = new Date().toISOString();
    writeFileSync(join(d.home, "profiles/red/chats/orphan.json"), JSON.stringify({
      id: "orphan", firstMessage: "Old question", sessionId: crypto.randomUUID(), createdAt: now, updatedAt: now,
      started: false, pending: ["Do not send"], ai: "claude",
    }));
    await d.respawn();
    await until(async () => (await d.api("GET", chats + "/orphan")).data.accountBlock?.code === "owner-missing", 15000, "missing owner held");
    expect((await d.api("GET", chats + "/orphan")).data).toMatchObject({ face: "", accountBlock: { unsent: "Do not send" } });
    expect((await phone(d, "POST", path + "/messages", { text: "Continue" })).status).toBe(200);
    await until(async () => !(await d.api("GET", path)).data.running, 20000, "reply on new agent");
    expect((await d.api("GET", path)).data).toMatchObject({ face: reviewer, provider: "codex", earlierSessions: [{ provider: "claude" }] });
    expect(await filtered(editor)).toEqual([]);
    await manage("hide");
    expect((await phone(d, "POST", path + "/messages", { text: "Stop" })).status).toBe(409);
    expect(await filtered(reviewer)).toMatchObject([{ id: chat.data.id, face: reviewer }]);
    const history = async () => (await d.api("GET", path + "/conversation")).data.entries
      .filter((e: any) => e.kind === "text").map((e: any) => e.chatFace);
    const before = await history();
    expect(before.length).toBeGreaterThan(0);
    expect([...new Set(before)]).toEqual([reviewer]);
    expect((await phone(d, "PATCH", path, { ai: editor })).data.face).toBe(editor);
    expect(await history()).toEqual(before);
    expect((await d.api("GET", path)).data).toMatchObject({ running: false, waiting: 0 });
  } finally {
    await d.stop();
  }
}, 90000);

test("handoffs protect queued text, stale windows and converted sessions", async () => {
  const d = await startDaemon({ env: { FAKE_TRANSCRIPT: "1", FAKE_STREAM_DELAY: "1200" } });
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "registry");
    writeRemoteJson(d.home, true);
    expect((await d.api("POST", "/api/profiles", { name: "Red", path: d.project })).status).toBe(201);
    const base = "/api/profiles/red";
    const a = "teammate:" + (await d.api("POST", base + "/teammates/first", { ai: "claude", name: "Editor" })).data.default;
    const b = "teammate:" + (await d.api("POST", base + "/teammates/create", { name: "reviewer", provider: "claude", scope: "global" })).data.teammate.name;
    const open = async () => {
      const chat = await phone(d, "POST", base + "/chats", { ai: a, text: "First" });
      expect(chat.status).toBe(201);
      return base + "/chats/" + chat.data.id;
    };
    const get = async (path: string) => (await d.api("GET", path)).data;
    const idle = async (path: string) => until(async () => !(await get(path)).running, 20000, "reply");
    const hand = (path: string, expectedFace: string, ai: string) => phone(d, "PATCH", path, { ai, expectedFace });
    const queue = await open();
    expect((await hand(queue, a, b)).status).toBe(200);
    expect((await phone(d, "POST", queue + "/messages", { text: "Only for B", expectedFace: b })).data.waiting).toBe(1);
    expect((await hand(queue, b, a)).status).toBe(200);
    const same = await open();
    const stale = await open();
    const changed = await open();
    await Promise.all([queue, same, stale, changed].map(idle));
    expect((await hand(same, a, b)).status).toBe(200);
    const sameAgent = (await phone(d, "POST", same + "/ticket", {})).status;
    expect((await hand(stale, a, b)).status).toBe(200);
    const staleSend = (await phone(d, "POST", stale + "/messages", { expectedFace: a, text: "Private" })).status;
    const staleAssign = (await hand(stale, a, a)).status;
    const interrupted = await open();
    expect((await hand(interrupted, a, b)).status).toBe(200);
    expect((await phone(d, "POST", interrupted + "/messages", { expectedFace: b, text: "For B after restart" })).data.waiting).toBe(1);
    d.kill();
    await d.exited();
    const dir = join(d.home, "profiles/red/chats");
    const file = (path: string) => JSON.parse(readFileSync(join(dir, path.split("/").at(-1) + ".json"), "utf8"));
    const saved = file(interrupted);
    expect(saved.interrupted.face).toBe(a);
    expect(saved.pending).toEqual([{ face: b, prompt: "For B after restart", by: "unknown" }]);
    writeFileSync(join(dir, "legacy.json"), JSON.stringify({ ...file(changed), id: "legacy", pending: ["Unaddressed"] }));
    await d.respawn();
    await until(async () => (await get(interrupted)).accountBlock?.ai === a, 20000, "interruption held");
    await idle(interrupted);
    expect((await get(interrupted)).conversationWith).toBe(b.slice(9));
    expect((await get(base + "/chats/legacy")).accountBlock?.unsent).toBe("Unaddressed");
    expect((await phone(d, "POST", same + "/ticket-draft", {})).status).toBe(409);
    expect((await phone(d, "POST", same + "/messages", { expectedFace: b, text: "Reply first" })).status).toBe(200);
    await idle(same);
    const authors = async () => (await get(same + "/conversation")).entries
      .filter((e: any) => e.role === "user" && e.kind === "text").map((e: any) => e.chatFace);
    expect(await authors()).toEqual([a, b]);
    expect((await hand(same, b, a)).status).toBe(200);
    expect(await authors()).toEqual([a, b]);
    expect((await phone(d, "POST", same + "/messages", { expectedFace: a, text: "Back to A" })).status).toBe(200);
    await idle(same);
    expect(await authors()).toEqual([a, b, a]);
    expect((await phone(d, "POST", same + "/ticket", {})).status).toBe(201);
    const home = base + "/bot-homes/" + a.slice(9);
    const { revision, profile } = (await phone(d, "POST", home, {})).data;
    const edit = { revision, profile: { ...profile, agent: { provider: "codex", model: null, effort: null } } };
    const confirm = (await phone(d, "POST", home + "/preview", edit)).data;
    expect((await phone(d, "POST", home + "/save", { ...edit, confirm })).status).toBe(200);
    const changedAgent = (await phone(d, "POST", changed + "/ticket", {})).status;
    expect({ sameAgent, changedAgent, staleSend, staleAssign, held: (await get(queue)).accountBlock?.unsent })
      .toEqual({ sameAgent: 409, changedAgent: 409, staleSend: 409, staleAssign: 409, held: "Only for B" });
  } finally {
    await d.stop();
  }
}, 90000);
