// Outside-in contract: Rewind, Undo rewind, Fork from here and Branch on tickets of other AIs than Claude (the routes
// of rust/board/crates/runloop/src/chat/routes.rs and runloop/branch.rs). Codex rewinds by copying its thread up to the message
// (`thread/fork` with `beforeTurnId`, test/fixtures/fake-codex.ts) and Undo switches back to the original; Gemini and
// Grok can't go back to a message (a plain 400) but Branch copies their whole conversation (`session/fork`,
// `_x.ai/session/fork`, test/fixtures/fake-agy.ts) and the new ticket shows the original's chat above its own.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Daemon, until } from "./daemon";
import { fixtureBot, startAgentDaemon as startDaemon } from "./huddle-bots";
import { readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";

let d: Daemon;
const REPO = resolve(import.meta.dir, "..", "..");
const SLUG = "ais";
const tp = (id: string, rest = "") => `/api/profiles/${SLUG}/tickets/${id}${rest}`;

beforeAll(async () => {
  d = await startDaemon();
  expect((await d.api("POST", "/api/profiles", { name: "AIs", path: d.project })).status).toBe(201);
  writeRemoteJson(d.home, true);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

/** The user's own folder of the test daemon (HOME), where the fake AIs keep their chats. */
const userHome = () => join(d.home, "..", "home");
const ticket = async (id: string) => (await d.api("GET", tp(id))).data;
const conversation = async (id: string) => (await d.api("GET", tp(id, "/conversation"))).data;
const userTexts = async (id: string) => (await conversation(id)).entries.filter((e: any) => e.role === "user" && e.kind === "text").map((e: any) => e.text as string);
const idle = (id: string, since: number) =>
  until(async () => {
    const t = await ticket(id);
    return !t.running && t.runEndedAt && Date.parse(t.runEndedAt) >= since && !(t.queued ?? []).length ? t : null;
  }, 30_000, `ticket ${id}'s run to end`);
const chat = async (id: string, text: string) => {
  const since = Date.now();
  expect((await d.api("POST", tp(id, "/chat"), { text })).status).toBe(202);
  return idle(id, since);
};

describe("Codex: Rewind copies the thread up to the message, Undo switches back", () => {
  const codexLog = () => readJsonl(d.env.FAKE_CODEX_LOG) as any[];
  const forks = () => codexLog().filter((l) => l.method === "thread/fork").map((l) => l.params);
  const rolloutOf = (id: string) => {
    const sessions = join(userHome(), ".codex", "sessions");
    const name = (readdirSync(sessions, { recursive: true }) as string[]).find((n) => n.endsWith(`-${id}.jsonl`));
    return name ? join(sessions, name) : null;
  };
  const entry = async (id: string, word: string) => (await conversation(id)).entries.find((e: any) => e.role === "user" && e.kind === "text" && e.text.includes(word));
  let id = "";
  let original = "";

  test("a Codex chat of three messages", async () => {
    const t = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { teammate: fixtureBot(d, "codex"), title: "Rewind on Codex", body: "", provider: "codex", model: "gpt-fake-1", effort: "low" })).data;
    id = t.id;
    for (const w of ["FIRST", "SECOND", "THIRD"]) await chat(id, `${w} message`);
    original = (await ticket(id)).sessionId;
    expect(original).toBeTruthy();
    await until(async () => (await userTexts(id)).length === 3, 10_000, "the three messages");
    // Only a message that started a turn can be rewound to, and it knows its turn.
    const third = await entry(id, "THIRD");
    expect(third).toMatchObject({ rewind: true, turnId: expect.any(String) });
  }, 90_000);

  test("Rewind: the ticket goes on in a copy that ends before the message; Undo goes back to the original", async () => {
    const third = await entry(id, "THIRD");
    const preview = await d.api("GET", tp(id, `/rewind?uuid=${third.uuid}`));
    expect(preview.status).toBe(200);
    expect(preview.data.blocked).toBeNull();
    const r = await d.api("POST", tp(id, "/rewind"), { uuid: third.uuid });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ undo: true, messages: 2 });
    expect(forks().at(-1)).toMatchObject({ threadId: original, beforeTurnId: third.turnId });
    const copy = (await ticket(id)).sessionId;
    expect(copy).not.toBe(original);
    expect(rolloutOf(copy)).toBeTruthy();
    await until(async () => (await userTexts(id)).length === 2, 10_000, "the chat to end before the third message");
    expect((await userTexts(id)).some((t: string) => t.includes("THIRD"))).toBe(false);

    expect((await d.api("GET", tp(id, "/rewind-undo"))).data).toMatchObject({ available: true, blocked: null, messages: 2 });
    // Undo is the user's own click.
    expect((await d.api("POST", tp(id, "/rewind-undo"), {})).status).toBe(403);
    const u = await phone(d, "POST", tp(id, "/rewind-undo"), {});
    expect(u.status).toBe(200);
    expect((await ticket(id)).sessionId).toBe(original);
    expect((await ticket(id)).rewindUndo ?? null).toBeNull();
    await until(async () => (await userTexts(id)).length === 3, 10_000, "the third message to come back");
  }, 60_000);

  test("Undo still works when Codex writes the copy's file only later, or adds lines without a message", async () => {
    writeFileSync(d.env.FAKE_CODEX_STATE, JSON.stringify({ forkNoFile: true }));
    try {
      const third = await entry(id, "THIRD");
      expect((await d.api("POST", tp(id, "/rewind"), { uuid: third.uuid })).status).toBe(200);
      const copy = (await ticket(id)).sessionId;
      expect(copy).not.toBe(original);
      expect(rolloutOf(copy)).toBeNull();
      expect((await d.api("GET", tp(id, "/rewind-undo"))).data).toMatchObject({ available: true, blocked: null });

      // Codex writes the copy's rollout now: the copied part (up to the third message's line), then lines of its own
      // that are no message of the user's.
      const src = rolloutOf(original)!;
      const raw = readFileSync(src, "utf8");
      const cut = raw.split("\n").findIndex((l) => l.includes(`"turn_id":"${third.turnId}"`));
      const end = Buffer.byteLength(raw.split("\n").slice(0, cut).join("\n") + "\n");
      const dir = join(src, "..");
      const file = join(dir, `rollout-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}-${copy}.jsonl`);
      const at = new Date().toISOString();
      writeFileSync(file, JSON.stringify({ timestamp: at, type: "session_meta", payload: { id: copy, forked_from_id: original, history_base: { thread_id: original, end_byte_offset: end } } }) + "\n");
      appendFileSync(file, JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "thread_name_updated", thread_name: "Rewind on Codex" } }) + "\n");
      await until(async () => (await userTexts(id)).length === 2, 10_000, "the copy's chat");
      expect((await d.api("GET", tp(id, "/rewind-undo"))).data).toMatchObject({ available: true, blocked: null });
      const u = await phone(d, "POST", tp(id, "/rewind-undo"), {});
      expect(u.status).toBe(200);
      expect((await ticket(id)).sessionId).toBe(original);
    } finally {
      rmSync(d.env.FAKE_CODEX_STATE, { force: true });
    }
  }, 60_000);

  test("after a message in the copy, Undo is refused (it would lose that message)", async () => {
    const third = await entry(id, "THIRD");
    expect((await d.api("POST", tp(id, "/rewind"), { uuid: third.uuid })).status).toBe(200);
    const copy = (await ticket(id)).sessionId;
    await chat(id, "AFTER the rewind");
    expect((await ticket(id)).sessionId).toBe(copy);
    await until(async () => (await userTexts(id)).length === 3, 10_000, "the message in the copy");
    const blocked = (await d.api("GET", tp(id, "/rewind-undo"))).data;
    expect(blocked.available).toBe(true);
    expect(blocked.blocked).toContain("moved on");
    expect((await phone(d, "POST", tp(id, "/rewind-undo"), {})).status).toBe(409);
    expect((await ticket(id)).sessionId).toBe(copy);
  }, 60_000);

  test("a second Rewind to a message from before the copy copies the original thread", async () => {
    const copy = (await ticket(id)).sessionId;
    const second = await entry(id, "SECOND");
    expect(second).toMatchObject({ rewind: true, turnThread: original });
    const before = forks().length;
    const r = await d.api("POST", tp(id, "/rewind"), { uuid: second.uuid });
    expect(r.status).toBe(200);
    // The copy doesn't know the original's turn; the original does.
    expect(forks().slice(before)).toEqual([
      expect.objectContaining({ threadId: copy, beforeTurnId: second.turnId }),
      expect.objectContaining({ threadId: original, beforeTurnId: second.turnId }),
    ]);
    const now = (await ticket(id)).sessionId;
    expect([original, copy]).not.toContain(now);
    await until(async () => (await userTexts(id)).length === 1, 10_000, "the chat to end before the second message");
    // Undo goes back to the copy the ticket was in.
    expect((await d.api("GET", tp(id, "/rewind-undo"))).data).toMatchObject({ available: true, blocked: null });
    expect((await phone(d, "POST", tp(id, "/rewind-undo"), {})).status).toBe(200);
    expect((await ticket(id)).sessionId).toBe(copy);
  }, 60_000);

  test("Fork from here makes a new Codex ticket from the thread up to the message", async () => {
    const third = await entry(id, "AFTER");
    const f = await phone(d, "POST", tp(id, "/fork"), { uuid: third.uuid });
    expect(f.status).toBe(201);
    expect(f.data.ticket).toMatchObject({ provider: "codex", conversationProvider: "codex" });
    const copy = (await ticket(id)).sessionId;
    expect(forks().at(-1)).toMatchObject({ threadId: copy, beforeTurnId: third.turnId });
    expect([copy, original]).not.toContain((await ticket(f.data.id)).sessionId);
  }, 60_000);
});

/** A done run on Gemini or Grok, with its session id. */
async function ranOn(provider: "gemini" | "grok", title: string, pick: { model?: string; effort?: string } = {}) {
  const t = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { teammate: fixtureBot(d, provider), title: `${title} RESULT-DONE`, provider, status: "ready", mode: "auto", ...pick })).data;
  return until(async () => {
    const x = await ticket(t.id);
    return x.outcome && !x.running && x.sessionId ? x : null;
  }, 30_000, `the ${provider} run to end`);
}

describe("Gemini and Grok: no Rewind or Fork from here, Branch copies the whole conversation", () => {
  const agyLog = () => readJsonl(d.env.FAKE_AGY_LOG) as any[];
  const grokLog = () => readJsonl(d.env.FAKE_GROK_LOG) as any[];

  for (const [provider, name] of [["gemini", "Gemini"], ["grok", "Grok"]] as const) {
    test(`${name}: Rewind and Fork from here answer a plain 400`, async () => {
      const t = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { teammate: fixtureBot(d, provider), title: `No rewind on ${name}`, body: "", provider })).data;
      const words = (what: string) => `${what} isn't available on ${name} tickets: ${name} can't go back to an earlier message.`;
      const get = await d.api("GET", tp(t.id, "/rewind?uuid=x"));
      expect([get.status, get.data.error]).toEqual([400, words("Rewind")]);
      const post = await d.api("POST", tp(t.id, "/rewind"), { uuid: "x" });
      expect([post.status, post.data.error]).toEqual([400, words("Rewind")]);
      const fork = await phone(d, "POST", tp(t.id, "/fork"), { uuid: "x" });
      expect([fork.status, fork.data.error]).toEqual([400, words("Fork from here")]);
    }, 30_000);
  }

  test("Gemini: Branch copies the session with agy's session/fork; the copied chat shows above the new one", async () => {
    const src = await ranOn("gemini", "Branch on Gemini");
    // agy's transcript of the session (the fake agy keeps none).
    const logs = join(userHome(), ".gemini", "antigravity-cli", "brain", src.sessionId, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    copyFileSync(join(REPO, "rust", "board", "crates", "ais", "src", "provider", "gemini", "fixtures", "transcript_full.jsonl"), join(logs, "transcript_full.jsonl"));
    const requestId = crypto.randomUUID(), ui = { "x-ckanban-source": "ui" };
    const b = await d.api("POST", tp(src.id, "/branch"), { requestId }, ui);
    expect(b.status).toBe(201);
    const nt = b.data.ticket;
    // Repeated after an answer that never came: the copy it made, no second one.
    const again = await d.api("POST", tp(src.id, "/branch"), { requestId }, ui);
    expect([again.status, again.data.ticket.id]).toEqual([200, nt.id]);
    expect(nt).toMatchObject({ title: `Branch: ${src.title}`, provider: "gemini", conversationProvider: "gemini", branchedFrom: src.id });
    const fork = agyLog().filter((l) => l.method === "session/fork").at(-1)!;
    expect(fork.params.sessionId).toBe(src.sessionId);
    expect(nt.sessionId).not.toBe(src.sessionId);
    expect(nt.sessionId).toBeTruthy();
    const note = async () => (await conversation(nt.id)).entries.filter((e: any) => e.kind === "board" && e.text.startsWith("Copied")).map((e: any) => e.text);
    const copied = await conversation(nt.id);
    expect(copied.entries.some((e: any) => e.role === "user")).toBe(true);
    expect(await note()).toEqual(["Copied from the earlier chat: Gemini still remembers the messages above."]);

    // After "Send in a fresh chat" Gemini no longer has it in mind.
    const fresh = await d.api("POST", tp(nt.id, "/fresh-chat"), {});
    expect(fresh.status).toBe(200);
    expect(await note()).toEqual(["Copied from the earlier chat."]);
  }, 60_000);

  test("Grok: Branch copies the session with _x.ai/session/fork, keeping the model and effort", async () => {
    const src = await ranOn("grok", "Branch on Grok", { model: "grok-mini", effort: "low" });
    expect(src).toMatchObject({ model: "grok-mini", effort: "low" });
    // Grok's transcript of the session, found through its meta.json (the fake grok keeps none).
    const host = join(userHome(), ".grok", "agent-host");
    mkdirSync(join(host, "sessions", src.sessionId), { recursive: true });
    writeFileSync(join(host, "sessions", src.sessionId, "meta.json"), JSON.stringify({ workspacePaths: ["/w"] }));
    const dir = join(host, "projects", "w", "agent-transcripts", src.sessionId);
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(REPO, "rust", "board", "crates", "ais", "src", "provider", "grok", "fixtures", "transcript.jsonl"), join(dir, `${src.sessionId}.jsonl`));
    const b = await d.api("POST", tp(src.id, "/branch"), {});
    expect(b.status).toBe(201);
    const nt = b.data.ticket;
    expect(nt).toMatchObject({ provider: "grok", conversationProvider: "grok", branchedFrom: src.id, model: "grok-mini", effort: "low" });
    const fork = grokLog().filter((l) => l.method === "_x.ai/session/fork").at(-1)!;
    expect(fork.params.sourceSessionId).toBe(src.sessionId);
    expect(nt.sessionId).not.toBe(src.sessionId);
    // Grok's copy carries the copied messages in its own chat, and its times have whole minutes: a message sent in
    // the copy is told apart by the server's mark, not by its time.
    const copiedBefore = (await conversation(src.id)).entries.length;
    mkdirSync(join(host, "sessions", nt.sessionId), { recursive: true });
    writeFileSync(join(host, "sessions", nt.sessionId, "meta.json"), JSON.stringify({ workspacePaths: ["/w"] }));
    const copyDir = join(host, "projects", "w", "agent-transcripts", nt.sessionId);
    mkdirSync(copyDir, { recursive: true });
    const sent = { role: "user", message: { content: [{ type: "text", text: "<timestamp>Friday, Dec 11, 2026, 9:30 AM (UTC+8)</timestamp>\n<user_query>\nSent in the copy\n</user_query>" }] } };
    writeFileSync(join(copyDir, `${nt.sessionId}.jsonl`), readFileSync(join(dir, `${src.sessionId}.jsonl`), "utf8").trimEnd() + "\n" + JSON.stringify(sent) + "\n");
    const entries = await until(async () => {
      const es = (await conversation(nt.id)).entries as any[];
      return es.some((e) => e.text === "Sent in the copy") ? es : null;
    }, 10_000, "the copy's chat");
    expect(entries.filter((e) => e.copied === true).length).toBe(copiedBefore);
    expect(entries.find((e) => e.text === "Sent in the copy")).toMatchObject({ role: "user", copied: false });
    // A ticket with no conversation yet can't be branched; the words name its AI.
    const none = (await d.api("POST", `/api/profiles/${SLUG}/tickets`, { teammate: fixtureBot(d, "grok"), title: "Nothing yet", body: "", provider: "grok" })).data;
    const refused = await d.api("POST", tp(none.id, "/branch"), {});
    expect([refused.status, refused.data.error]).toEqual([400, "this ticket has no Grok conversation to branch yet"]);
  }, 60_000);
});
