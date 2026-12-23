// Outside-in contract: a message an AI has ready for someone else (offer_message). Only the user sends it, once, with
// exactly the text they approved; see contracts/api.md (send-cards) and contracts/schemas/ticket.schema.json sendCards.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_CMD, type Daemon, until } from "./daemon";
import { readJsonl } from "./files";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { startMcp } from "./mcp";
import { phone, writeRemoteJson } from "./phone";
import { Scripts, scriptDir, settled } from "./runs";
import { schemaProblems } from "./schema";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "sends";
const T = `/api/profiles/${SLUG}/tickets`;
const SLACK = { channel: "C0123456789", thread: "1766480000.123456" };
const HELLO = { to: "Mei Ling", where: "WhatsApp", text: "Saturday at 10am works.\n\nIs that OK for you?" };
let n = 0;

/** A ticket whose first run is over; script: its name, for what later runs do. */
async function ticket(): Promise<{ id: string; script: string }> {
  const script = `m${++n}`;
  const mark = s.set(script, [{ summary: "Done.", tryIt: "x" }]);
  const r = await d.api("POST", T, { title: `Message ${n}`, body: mark, status: "ready", mode: "auto" });
  expect(r.status).toBe(201);
  await settled(d, SLUG, r.data.id, (x) => x.runCount === 1);
  return { id: r.data.id, script };
}
const get = async (id: string) => (await d.api("GET", `${T}/${id}`)).data;
const run = (id: string, path: string, body: object = {}) => d.api("POST", `${T}/${id}/send-cards${path}`, body, { "x-ckanban-run": `${SLUG}/${id}` });
const user = (id: string, path: string, body: object = {}) => phone(d, "POST", `${T}/${id}/send-cards${path}`, body);
async function offer(id: string, body: object = HELLO) {
  const r = await run(id, "", body);
  expect(r.status).toBe(201);
  return r.data.card;
}
/** Claude's hook, as a run of the ticket starts it before a Slack message. */
async function hook(id: string, input: object, env: Record<string, string> = {}): Promise<number> {
  // Not what this test itself runs in, maybe a board run of its own.
  const own = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CKANBAN_")));
  const p = Bun.spawn([...CLI_CMD, "--check-send"], {
    stdin: new TextEncoder().encode(JSON.stringify({ tool_name: "mcp__slack__slack_send_message", tool_input: input })), stdout: "pipe", stderr: "pipe",
    env: { ...own, CKANBAN_HOME: d.home, CKANBAN_PORT: String(new URL(d.url).port), CKANBAN_TICKET: `${SLUG}/${id}`, ...env },
  });
  return p.exited;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-sends-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  expect((await d.api("POST", "/api/profiles", { name: "Sends", path: d.project })).status).toBe(201);
  writeRemoteJson(d.home, true);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

describe("messages to send", () => {
  test("two devices send it once, the AI gets the exact text, and the record says how it went", async () => {
    const { id, script } = await ticket();
    const c = await offer(id);
    expect(c).toMatchObject({ state: "waiting", version: 1, to: "Mei Ling" });
    expect((await get(id)).attention).toMatchObject({ kind: "questions", label: "Send to Mei Ling?" });

    // Neither the ticket's own run nor another ticket's can press Send.
    expect((await run(id, `/${c.id}/send`, { version: 1 })).status).toBe(403);
    const link = "https://web.whatsapp.com/";
    s.set(script, [{ summary: "Sent.", tryIt: "x", calls: [{ method: "POST", path: `${T}/${id}/send-cards/${c.id}/report`, body: { state: "sent", text: HELLO.text, link } }] }]);
    const taps = await Promise.all([1, 2, 3].map(() => user(id, `/${c.id}/send`, { version: 1, via: "alert" })));
    expect(taps.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(taps.find((r) => r.status === 409)!.data.error).toBe("This message is already on its way.");

    const t = await settled(d, SLUG, id, (x) => x.sendCards[0].state === "sent", 40_000);
    const yes = s.runs(script).slice(1);
    expect(yes).toHaveLength(1);
    expect(yes[0].prompt!.split(HELLO.text)).toHaveLength(2);
    expect(t.sendCards[0]).toMatchObject({ via: "alert", sentLink: link });
    expect(t.sendCards[0].sentText).toBeUndefined();
    expect(schemaProblems("ticket.schema.json", t).filter((x) => x.includes("sendCards"))).toEqual([]);

    const page = (await d.api("GET", "/api/sent-messages")).data;
    expect(page.before).toBeNull();
    expect(page.rows[0]).toMatchObject({ id: c.id, ticketId: id, text: HELLO.text, link, via: "alert" });
    const rows = readJsonl(join(d.home, "sent-messages.jsonl"));
    expect(rows).toHaveLength(1);
    expect(schemaProblems("sent-message.schema.json", rows[0])).toEqual([]);
    // An old alert: nothing goes out again, and it says so.
    const late = await user(id, `/${c.id}/send`, { version: 1, via: "alert" });
    expect([late.status, late.data.error]).toEqual([409, "This message was already sent."]);
  }, 90_000);

  test("Send in a Planning chat reaches the AI there, and the ticket stays in Planning", async () => {
    const script = `m${++n}`;
    const mark = s.set(script, [{ summary: "Ready to send.", status: "questions" }, { summary: "Sent." }]);
    const made = await d.api("POST", T, { title: `Message ${n}`, body: mark, status: "planning", mode: "interview" });
    expect(made.status).toBe(201);
    const { id } = made.data;
    if (!s.runs(script).length) await phone(d, "POST", `${T}/${id}/chat`, { text: "Write to Mei Ling with me." });
    await until(async () => s.runs(script).length === 1 && !(await get(id)).running, 40_000, "the Planning reply");
    // Its rules name the card.
    expect(s.runs(script)[0].prompt).toContain("prefer to show it with offer_message");
    const c = await offer(id);
    expect((await user(id, `/${c.id}/send`, { version: 1, via: "ticket" })).status).toBe(200);
    await until(async () => s.runs(script).length === 2 && !(await get(id)).running, 40_000, "the yes");
    expect(s.runs(script)[1].prompt).toContain("The user pressed Send.");
    expect(s.runs(script)[1].prompt).toContain(HELLO.text);
    expect((await get(id)).status).toBe("planning");
  }, 90_000);

  test("after Undo and Not now the AI never hears of it; a changed card refuses the old one", async () => {
    const { id } = await ticket();
    const c = await offer(id);
    expect((await user(id, `/${c.id}/send`, { version: 1 })).data.card.state).toBe("counting");
    expect((await user(id, `/${c.id}/undo`)).data.card.state).toBe("waiting");
    await offer(id, { id: c.id, text: "Sunday at 2pm works." });
    const old = await user(id, `/${c.id}/send`, { version: 1, via: "alert" });
    expect(old.status).toBe(409);
    expect(old.data.error).toStartWith("This message changed.");
    expect((await user(id, `/${c.id}/dismiss`)).data.card.state).toBe("dismissed");
    await Bun.sleep(11_500);
    const t = await get(id);
    expect([t.runCount, t.running, t.sendCards[0].state]).toEqual([1, false, "dismissed"]);
    expect((await user(id, `/${c.id}/restore`)).data.card.state).toBe("waiting");
  }, 60_000);

  test("the user's own words are what goes out, also when the board restarts in the 10 seconds", async () => {
    const { id, script } = await ticket();
    const c = await offer(id);
    s.set(script, [{ summary: "Sent.", tryIt: "x" }]);
    expect((await user(id, `/${c.id}/send`, { version: 1, text: "Sunday at 2pm?", via: "phone" })).status).toBe(200);
    d.kill("SIGTERM");
    await d.exited();
    await d.respawn();
    await settled(d, SLUG, id, (x) => x.runCount === 2, 60_000);
    const yes = s.runs(script).slice(1);
    expect(yes).toHaveLength(1);
    expect(yes[0].prompt).toContain("Sunday at 2pm?");
    expect(yes[0].prompt).not.toContain("Saturday");
    // The run ended without a word about it.
    await settled(d, SLUG, id, (x) => x.sendCards[0].unsure, 40_000);
    expect((await get(id)).attention?.label).toBe("Check if a message went out");
  }, 120_000);

  test("a Slack message is stopped only when the approved one says something else", async () => {
    const { id, script } = await ticket();
    const say = (message: string, more: object = {}) => ({ channel_id: SLACK.channel, thread_ts: SLACK.thread, message, ...more });
    expect(await hook(id, say("No card yet"))).toBe(0);
    const c = await offer(id, { to: "#mobile-core", where: "Slack", text: "The login fix is live.", slack: SLACK });
    expect(await hook(id, say("Not approved yet, so nothing is held"))).toBe(0);
    s.set(script, [{ summary: "Waiting.", tryIt: "x" }]);
    expect((await user(id, `/${c.id}/send`, { version: 1 })).status).toBe(200);
    await settled(d, SLUG, id, (x) => x.runCount === 2, 40_000);
    expect(await hook(id, say("Something else", { thread_ts: "1766489999.000001" }))).toBe(0);
    // The board can't be asked: the message goes.
    expect(await hook(id, say("Something else"), { CKANBAN_PORT: "1" })).toBe(0);
    expect(await hook(id, say("The login fix is live on staging."))).toBe(2);
    expect((await get(id)).sendCards[0]).toMatchObject({ state: "waiting", version: 3, text: "The login fix is live on staging.", stopped: expect.any(String) });
    // The card is closed: nothing is held any more. Another ticket's run can't do that.
    const other = await ticket();
    expect((await d.api("POST", `${T}/${id}/send-cards/${c.id}/dismiss`, {}, { "x-ckanban-run": `${SLUG}/${other.id}` })).status).toBe(403);
    expect((await user(id, `/${c.id}/dismiss`)).status).toBe(200);
    expect(await hook(id, say("The login fix is live on staging."))).toBe(0);
  }, 90_000);

  test("Always OK: only the user adds it, the next status reply asks nothing, and Remove asks again", async () => {
    const { id, script } = await ticket();
    const reply = (text: string, more: object = {}) => ({ to: "#mobile-core", where: "Slack", place: '#mobile-core, thread "Login fix"', text, kind: "status", slack: SLACK, ...more });
    s.set(script, [{ summary: "Sent.", tryIt: "x" }]);
    const c = await offer(id, reply("Fixed on staging."));
    expect((await run(id, `/${c.id}/send`, { version: 1, always: true })).status).toBe(403);
    expect((await user(id, `/${c.id}/send`, { version: 1, always: true })).status).toBe(200);
    expect((await d.api("GET", "/api/always-ok")).data).toEqual([]);
    await settled(d, SLUG, id, (x) => x.runCount === 2, 40_000);
    const list = (await d.api("GET", "/api/always-ok")).data;
    expect(list).toHaveLength(1);
    expect(schemaProblems("always-ok.schema.json", JSON.parse(readFileSync(join(d.home, "always-ok.json"), "utf8")))).toEqual([]);

    const next = await offer(id, reply("Live now."));
    expect(next).toMatchObject({ state: "approved", via: "always" });
    // Another thread, or no status reply: asked as before.
    expect((await offer(id, reply("Hi", { slack: { ...SLACK, thread: "1766489999.000002" } }))).state).toBe("waiting");
    expect((await offer(id, reply("It costs 200.", { kind: "message" }))).state).toBe("waiting");
    expect((await run(id, `/${next.id}/report`, { state: "sent", text: "Live now." })).data.card.state).toBe("sent");
    expect((await d.api("GET", "/api/sent-messages?limit=1")).data.rows[0]).toMatchObject({ id: next.id, via: "always" });

    const tools = await startMcp(d, { env: { CKANBAN_TICKET: `${SLUG}/${id}` } });
    try {
      expect((await tools.call("always_ok", {})).text).toContain(list[0].id);
      // A run may take one away while it works; this one is over, so here the user does.
      expect((await tools.call("always_ok", { remove: list[0].id })).text).toContain("working right now");
      expect((await phone(d, "DELETE", `/api/always-ok/${list[0].id}`)).status).toBe(200);
      const asked = await tools.call("offer_message", reply("Closed."));
      expect(asked.text).toContain("is shown to the user with Send, Edit and Not now");
    } finally {
      await tools.close();
    }
    expect((await d.api("GET", "/api/always-ok")).data).toEqual([]);
  }, 90_000);
});
