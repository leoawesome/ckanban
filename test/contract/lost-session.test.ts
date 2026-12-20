// Outside-in contract: a ticket whose AI session can't be resumed carries on in a new session whose first prompt holds
// the old chat as text, from the board's run log (Claude Code deletes its session files after 30 days). Two ways in:
// the session file is gone before the run (found before any resume), and the resume itself fails with "No
// conversation found". The old session goes to `earlierSessions` marked `lost`, the chat shows the old messages, a
// divider and a note, and the reply in the new session goes through.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { defaultId, fixtureBot, startAgentDaemon as startDaemon } from "./huddle-bots";
import { parseTicketFile, readJsonl } from "./files";
import { settled } from "./runs";

let d: Daemon;
const SLUG = "lost";
const P = `/api/profiles/${SLUG}`;
const T = (id: string) => `${P}/tickets/${id}`;

beforeAll(async () => {
  d = await startDaemon({ env: { FAKE_TRANSCRIPT: "1" } });
  expect((await d.api("POST", "/api/profiles", { name: "Lost", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const meta = (id: string) => parseTicketFile(readFileSync(join(d.home, "profiles", SLUG, "tickets", id, "ticket.md"), "utf8")).meta;
const runsWith = (text: string) => (existsSync(d.env.FAKE_ARGS_FILE) ? (readJsonl(d.env.FAKE_ARGS_FILE) as any[]) : []).filter((l) => typeof l.prompt === "string" && l.prompt.includes(text));
/** Where Claude (the fake) saved the session, whatever folder the run used. */
function transcript(sid: string): string | null {
  const root = join(d.env.CLAUDE_CONFIG_DIR, "projects");
  for (const dir of readdirSync(root)) {
    const f = join(root, dir, `${sid}.jsonl`);
    if (existsSync(f)) return f;
  }
  return null;
}

async function chatTicket(title: string): Promise<{ id: string; sid: string }> {
  const t = (await d.api("POST", `${P}/tickets`, { teammate: defaultId, title, body: "Quote a reception counter for a customer.", mode: "auto", status: "ready" })).data;
  await settled(d, SLUG, t.id, (x) => x.sessionStarted === true);
  expect((await d.api("POST", `${T(t.id)}/chat`, { text: `${title}: the counter is 155 x 100 cm and the price is RM5,300` })).status).toBe(202);
  const after = await settled(d, SLUG, t.id, (x) => (x.runCount ?? 0) >= 2);
  await until(() => transcript(after.sessionId), 15_000, "the transcript");
  return { id: t.id, sid: after.sessionId };
}

function expectCarried(id: string, title: string, oldSid: string, ask: string) {
  const run = runsWith(ask).at(-1);
  expect(run).toBeTruthy();
  expect(run.prompt).toContain("# Earlier conversation");
  expect(run.prompt).toContain(`${title}: the counter is 155 x 100 cm and the price is RM5,300`);
  expect(run.prompt).toContain("the earlier session on this ticket can't be resumed");
  expect(run.args).toContain("--session-id");
  const m = meta(id);
  expect(m.sessionId).not.toBe(oldSid);
  expect(m.carryChat ?? null).toBeNull();
  expect(m.freshSession).toBe(false);
  // The divider says the messages went as text only now that they did.
  expect(m.earlierSessions.at(-1)).toMatchObject({ sessionId: oldSid, lost: true, carried: true });
}

test("a session file gone before the run: the next message carries the old chat and gets its reply", async () => {
  const title = "Gone before";
  const { id, sid } = await chatTicket(title);
  rmSync(transcript(sid)!);
  const ask = "Gone before: what size was the counter?";
  expect((await d.api("POST", `${T(id)}/chat`, { text: ask })).status).toBe(202);
  const t = await settled(d, SLUG, id, (x) => (x.runCount ?? 0) >= 3);
  expect(t.error ?? null).toBeNull();
  expectCarried(id, title, sid, ask);
  // No resume was tried for the lost session.
  expect((readJsonl(d.env.FAKE_ARGS_FILE) as any[]).some((l) => l.args.includes("--resume") && l.args.includes(sid) && l.prompt?.includes(ask))).toBe(false);

  // The chat: the old messages from the board's log, the divider, then the new message and its reply.
  const conv = (await d.api("GET", `${T(id)}/conversation`)).data;
  const texts: string[] = conv.entries.map((e: any) => String(e.text ?? ""));
  const old = texts.findIndex((x) => x.includes("the counter is 155 x 100 cm"));
  const div = texts.findIndex((x) => x === "New session from here: the earlier one was gone, so the AI got the messages above as text.");
  const now = texts.findIndex((x) => x === ask);
  expect(old).toBeGreaterThanOrEqual(0);
  expect(div).toBeGreaterThan(old);
  expect(now).toBeGreaterThan(div);
  const notes = (readJsonl(join(d.home, "profiles", SLUG, "tickets", id, "comments.jsonl")) as any[]).map((c) => c.text);
  expect(notes).toContain("The earlier session was gone, so Claude continued in a new one with this chat as context.");

  // The next message resumes the new session as usual (no old chat carried again).
  const again = "Gone before: thanks";
  expect((await d.api("POST", `${T(id)}/chat`, { text: again })).status).toBe(202);
  await settled(d, SLUG, id, (x) => (x.runCount ?? 0) >= 4);
  const r = runsWith(again).at(-1);
  expect(r.args).toContain("--resume");
  expect(r.prompt).not.toContain("# Earlier conversation");
}, 90_000);

test("a resume that fails with session missing: the retry carries the old chat and succeeds", async () => {
  const title = "Resume fails";
  const { id, sid } = await chatTicket(title);
  // The board still finds a file for the session, but Claude's resume (in the run's folder) doesn't.
  const file = transcript(sid)!;
  const elsewhere = join(d.env.CLAUDE_CONFIG_DIR, "projects", "-some-other-folder");
  mkdirSync(elsewhere, { recursive: true });
  renameSync(file, join(elsewhere, `${sid}.jsonl`));
  const ask = "Resume fails: what was the price?";
  expect((await d.api("POST", `${T(id)}/chat`, { text: ask })).status).toBe(202);
  const t = await settled(d, SLUG, id, (x) => (x.runCount ?? 0) >= 3);
  expect(t.error ?? null).toBeNull();
  expect(t.outcome).not.toBe("failed");
  const tries = runsWith(ask);
  expect(tries[0].args).toContain("--resume");
  expectCarried(id, title, sid, ask);
}, 90_000);

// Codex, Gemini and Grok: their resume answers that the conversation is missing (the fakes' `lost` state); the retry
// starts a new conversation whose first prompt carries the old chat.
for (const [provider, name, stateKey, logKey] of [
  ["codex", "Codex", "FAKE_CODEX_STATE", "FAKE_CODEX_LOG"],
  ["gemini", "Gemini", "FAKE_AGY_STATE", "FAKE_AGY_LOG"],
  ["grok", "Grok", "FAKE_GROK_STATE", "FAKE_GROK_LOG"],
] as const) {
  test(`${name}: a lost conversation carries on in a new one with the old chat as text`, async () => {
    const pick = provider === "codex" ? { model: "gpt-fake-1", effort: "low" } : {};
    const t = (await d.api("POST", `${P}/tickets`, { teammate: fixtureBot(d, provider), title: `Lost on ${name}`, body: "Remember things.", provider, status: "ready", mode: "auto", ...pick })).data;
    await settled(d, SLUG, t.id, (x) => x.sessionStarted === true && !!x.sessionId);
    expect((await d.api("POST", `${T(t.id)}/chat`, { text: `${name}: the code word is pelican` })).status).toBe(202);
    const before = await settled(d, SLUG, t.id, (x) => (x.runCount ?? 0) >= 2);
    const sid = before.sessionId;
    await Bun.write(d.env[stateKey], JSON.stringify({ lost: [sid] }));
    try {
      const ask = `${name}: what was the code word?`;
      expect((await d.api("POST", `${T(t.id)}/chat`, { text: ask })).status).toBe(202);
      const after = await settled(d, SLUG, t.id, (x) => (x.runCount ?? 0) >= 3);
      expect(after.error ?? null).toBeNull();
      expect(after.outcome).not.toBe("failed");
      const sent = (readJsonl(d.env[logKey]) as any[]).map((l) => JSON.stringify(l)).filter((l) => l.includes(ask));
      const carried = sent.find((l) => l.includes("# Earlier conversation"));
      expect(carried).toBeTruthy();
      expect(carried).toContain(`${name}: the code word is pelican`);
      const m = meta(t.id);
      expect(m.sessionId).not.toBe(sid);
      expect(m.carryChat ?? null).toBeNull();
      expect(m.earlierSessions.at(-1)).toMatchObject({ sessionId: sid, lost: true });
      const notes = (readJsonl(join(d.home, "profiles", SLUG, "tickets", t.id, "comments.jsonl")) as any[]).map((c) => c.text);
      expect(notes).toContain(`The earlier session was gone, so ${name} continued in a new one with this chat as context.`);
    } finally {
      rmSync(d.env[stateKey], { force: true });
    }
  }, 90_000);
}
