import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { until } from "./daemon";
import { startLegacyDaemon as startDaemon } from "./legacy-team";
import { parseTicketFile, readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";

test("search old titles, discard a draft, reject stale edits and confirm once", async () => {
  const answer = { title: "Login", description: "Repair login." };
  const d = await startDaemon({ env: { FAKE_TRANSCRIPT: "1", FAKE_SIDE_JSON: "1", FAKE_SIDE_TEXT: JSON.stringify(answer) } });
  try {
    await d.api("POST", "/api/profiles", { name: "Ask", path: d.project });
    writeRemoteJson(d.home, true);
    const base = "/api/profiles/ask/chats";
    const root = join(d.home, "profiles", "ask");
    const post = (path: string, body: object = {}) => phone(d, "POST", base + path, body);
    const line = "Long ".repeat(40) + "Login ending";
    const { id, sessionId } = (await post("", { text: line })).data;
    await until(async () => (await d.api("GET", base + "/" + id)).data.started, 20000, "reply");
    const file = join(root, "chats", id + ".json");
    const before = readFileSync(file, "utf8");
    const old = { ...JSON.parse(before), updatedAt: "2020-01-01", id: "old", firstMessage: "## " + line + "\nignore me" };
    writeFileSync(join(root, "chats/old.json"), JSON.stringify(old));
    writeFileSync(join(root, "chats/renamed.json"), JSON.stringify({ ...old, id: "renamed", title: "Manual" }));
    const search = base + "?q=ENDING&limit=1&ai=claude";
    const page = (await d.api("GET", search)).data;
    expect(page.chats[0]).toMatchObject({ id, title: line });
    const next = (await d.api("GET", search + "&before=" + encodeURIComponent(page.next))).data;
    expect(next.chats[0]).toMatchObject({ id: "renamed", title: "Manual" });
    const last = (await d.api("GET", search + "&before=" + encodeURIComponent(next.next))).data;
    expect(last.chats[0]).toMatchObject({ id: "old", title: line });
    expect(last.next).toBeNull();
    expect((await d.api("GET", base + "?q=manual")).data.chats[0]).toMatchObject({ title: "Manual", renamed: true });

    const draft = "/" + id + "/ticket-draft";
    const confirm = "/" + id + "/ticket";
    expect((await d.api("POST", base + draft, {})).status).toBe(403);
    const first = (await post(draft)).data;
    expect(first).toMatchObject(answer);
    expect(readFileSync(file, "utf8")).toBe(before);
    await phone(d, "PATCH", base + "/" + id, { title: "Updated" });
    expect((await post(confirm, first)).status).toBe(409);
    const feature = (await d.api("POST", "/api/profiles/ask/tickets", { title: "Login work" })).data;
    const edits = { ...(await post(draft)).data, title: "Fix login", description: "Restore the login page.", partOf: feature.id };
    expect((await post(confirm, { ...edits, description: " " })).status).toBe(400);
    const results = await Promise.all([post(confirm, edits), post(confirm, edits)]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    const { ticket } = results.find(r => r.status === 201)!.data;
    expect(ticket).toMatchObject({ title: edits.title, body: edits.description, sessionId, partOf: feature.id });
    expect(parseTicketFile(readFileSync(join(root, "tickets", ticket.id, "ticket.md"), "utf8"))).toMatchObject({
      meta: { title: edits.title, sessionId, partOf: feature.id }, body: edits.description,
    });
    expect(JSON.parse(readFileSync(file, "utf8")).ticketId).toBe(ticket.id);
    expect((await post(draft)).status).toBe(409);
  } finally {
    await d.stop();
  }
}, 60000);

test("draft stdin follows rewind, undo and replacement and stays in this chat", async () => {
  const d = await startDaemon({ env: { FAKE_TRANSCRIPT: "1", FAKE_UUIDS: "1", FAKE_ARGS_SIDE: "1", FAKE_SIDE_STDIN: "1",
    FAKE_SIDE_JSON: "1", FAKE_SIDE_TEXT: JSON.stringify({ title: "Title", description: "Body" }) } });
  try {
    await d.api("POST", "/api/profiles", { name: "Ask", path: d.project });
    writeRemoteJson(d.home, true);
    const base = "/api/profiles/ask/chats";
    const post = (path: string, body = {}) => phone(d, "POST", base + path, body);
    const wait = (id: string) => until(async () => {
      const c = (await d.api("GET", base + "/" + id)).data;
      return c.started && !c.running;
    }, 20000, "finished reply");
    const draft = async (id: string) => {
      expect((await post("/" + id + "/ticket-draft")).status).toBe(200);
      return readJsonl(join(d.home, "..", "claude-args.jsonl")).filter(r => r.side && r.args.some((a: string) => a.includes("Draft only a ticket"))).at(-1).prompt;
    };
    const a = (await post("", { text: "discard622" })).data.id;
    await wait(a);
    const b = (await post("", { text: "foreign933" })).data.id;
    await wait(b);
    const other = await draft(b);
    expect(other).toContain("foreign933");
    expect(other).not.toContain("discard622");
    const { uuid } = (await d.api("GET", base + "/" + a + "/conversation")).data.entries[0];
    const cut = () => post("/" + a + "/rewind", { uuid });
    expect((await cut()).status).toBe(200);
    expect((await post("/" + a + "/rewind-undo")).status).toBe(200);
    expect(await draft(a)).toContain("discard622");
    expect((await cut()).status).toBe(200);
    await post("/" + a + "/messages", { text: "survives411" });
    await wait(a);
    const input = await draft(a);
    expect(input).toContain("survives411");
    expect(input).not.toContain("foreign933");
    expect(input).not.toContain("discard622");

    // Simulate metadata saved by a build that did not clear the discarded opener.
    const file = join(d.home, "profiles/ask/chats", a + ".json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.firstMessage).toBe("survives411");
    writeFileSync(file, JSON.stringify({ ...saved, firstMessage: "discard622" }));
    expect((await phone(d, "POST", "/api/profiles/ask/huddle-presets",
      { name: "rex", label: "Rex", prompt: "Check sums.", provider: "claude" })).status).toBe(201);
    expect((await phone(d, "PATCH", base + "/" + a, { ai: "teammate:rex" })).status).toBe(200);
    await post("/" + a + "/messages", { text: "latest522" });
    await wait(a);
    const switched = await draft(a);
    expect(switched).toContain("latest522");
    expect(switched).toContain("survives411");
    expect(switched).not.toContain("discard622");
    expect(switched).not.toContain("foreign933");
    const made = await post("/" + a + "/ticket", (await post("/" + a + "/ticket-draft")).data);
    expect(made.status).toBe(201);
    expect((await phone(d, "DELETE", base + "/" + a)).status).toBe(204);
    d.kill();
    await d.exited();
    await d.respawn();
    const page = await d.api("GET", "/api/profiles/ask/tickets/" + made.data.ticket.id + "/conversation");
    expect(page.data.entries.filter((e: any) => e.role === "user").map((e: any) => e.text)).toEqual(["survives411", "latest522"]);
  } finally { await d.stop(); }
}, 60000);

test("converted log-only sessions and linked files survive deletion and restart", async () => {
  const d = await startDaemon();
  try {
    await d.api("POST", "/api/profiles", { name: "Ask", path: d.project });
    writeRemoteJson(d.home, true);
    const root = join(d.home, "profiles/ask/chats");
    const base = "/api/profiles/ask/chats/";
    const sessionId = crypto.randomUUID();
    const old = crypto.randomUUID();
    const earlierSessions = [{ sessionId: old, endedAt: "2026-10-23T00:00:00Z" }];
    const output = join(root, "switch/outputs/screen.png");
    mkdirSync(join(root, "switch/outputs"), { recursive: true });
    writeFileSync(output, "screen");
    writeFileSync(join(root, "switch.json"), JSON.stringify({
      id: "switch", sessionId, provider: "codex", ai: "codex", earlierSessions, started: true, firstMessage: "old311",
    }));
    const log = [old, sessionId].map((session_id, i) => JSON.stringify({ run: i + 1, at: "2026-10-23T00:00:00Z",
      event: { type: "user", session_id, uuid: crypto.randomUUID(), isReplay: true, parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "text", text: i ? "new477 " + output : "old311" }] } } })).join("\n") + "\n";
    writeFileSync(join(root, "switch.activity.jsonl"), log);
    expect((await d.api("GET", base + "switch/conversation")).data.entries.length).toBe(3);
    const made = await phone(d, "POST", base + "switch/ticket", {});
    expect(made.status).toBe(201);
    const id = made.data.ticket.id;
    expect((await phone(d, "DELETE", base + "switch")).status).toBe(204);
    d.kill();
    await d.exited();
    await d.respawn();
    const ticket = "/api/profiles/ask/tickets/" + id;
    expect((await d.api("GET", ticket)).data).toMatchObject({ provider: "codex", sessionId });
    const entries = (await d.api("GET", ticket + "/conversation")).data.entries;
    expect(entries.filter((e: any) => e.role === "user").map((e: any) => e.text)).toEqual(["old311", "new477 " + output]);
    expect(readFileSync(output, "utf8")).toBe("screen");
  } finally { await d.stop(); }
}, 60000);

test("failed history transfer leaves the chat unconverted", async () => {
  const d = await startDaemon();
  try {
    await d.api("POST", "/api/profiles", { name: "Ask", path: d.project });
    writeRemoteJson(d.home, true);
    const root = join(d.home, "profiles/ask/chats");
    mkdirSync(join(root, "broken.activity.jsonl"), { recursive: true });
    const file = join(root, "broken.json");
    writeFileSync(file, JSON.stringify({ id: "broken", started: true, sessionId: crypto.randomUUID(), firstMessage: "keep" }));
    expect((await phone(d, "POST", "/api/profiles/ask/chats/broken/ticket", {})).status).toBeGreaterThanOrEqual(400);
    expect(JSON.parse(readFileSync(file, "utf8")).ticketId).toBeFalsy();
  } finally { await d.stop(); }
}, 60000);
