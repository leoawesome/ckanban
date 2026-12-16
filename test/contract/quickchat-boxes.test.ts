// Outside-in contract: the key box (ask_keys) and Connect box (ask_connection) in a quick chat, and their answer routes
// `POST /api/profiles/:p/chats/:cid/key-cards/:uuid` and `.../connect-cards/:uuid` (contracts/api.md, "Quick chats"):
// user only, never a front desk chat, answered once, the answer kept on the chat, and the chat carrying on by itself in a
// new run that has the saved key in its environment. Also: `ask_keys` through `ckanban mcp` in a quick chat and its
// refusal for the Telegram front desk.
//
// User-only routes refuse this test process on the local port, so the user's answers go through phone access (phone.ts).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { startMcp } from "./mcp";
import { phone, writeRemoteJson } from "./phone";

let d: Daemon;
const SLUG = "qbox";
const base = `/api/profiles/${SLUG}/chats`;
const dir = mkdtempSync(join(tmpdir(), "ck-contract-qbox-"));
const argsFile = join(dir, "claude-args.jsonl");
// Long and unusual, so finding it in an answer can't be an accident.
const KEY = "sntrys_QUICKCHAT_value_4b7e1d93a0";

beforeAll(async () => {
  d = await startDaemon({
    env: {
      FAKE_ARGS_FILE: argsFile,
      FAKE_ENV_KEYS: "SENTRY_AUTH_TOKEN",
      // Every run of the fake Claude asks for a key (tool use id tu_keys) and to connect Gmail (tu_connect).
      FAKE_ASK_KEYS: JSON.stringify({ keys: [{ envName: "SENTRY_AUTH_TOKEN", label: "Sentry auth token" }], reason: "to upload source maps" }),
      FAKE_ASK_CONNECTION: JSON.stringify({ service: "claude.ai Gmail", reason: "to find the Acme invoice" }),
    },
    before: ({ home }) => writeRemoteJson(home, true),
  });
  expect((await d.api("POST", "/api/profiles", { name: "QBox", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

const idle = (id: string) => until(async () => {
  const c = (await d.api("GET", `${base}/${id}`)).data;
  return c && !c.running && c.started ? c : null;
}, 20_000, `chat ${id} to finish its reply`);

/** A new chat whose first reply shows both boxes. */
const askedChat = async (text: string) => {
  const made = await phone(d, "POST", base, { text });
  expect(made.status).toBe(201);
  const id = made.data.id as string;
  await idle(id);
  const conv = (await d.api("GET", `${base}/${id}/conversation`)).data;
  // What the screen looks for: entries with `keys` / `connect`, their uuid the box id.
  expect(conv.entries.find((e: any) => e.uuid === "tu_keys")?.keys).toMatchObject({ keys: [{ envName: "SENTRY_AUTH_TOKEN", label: "Sentry auth token" }], reason: "to upload source maps" });
  expect(conv.entries.find((e: any) => e.uuid === "tu_connect")?.connect).toEqual({ service: "claude.ai Gmail", reason: "to find the Acme invoice" });
  return id;
};

test("the key box in a quick chat: Save keeps the key for the board, marks the box and the chat carries on with it", async () => {
  const id = await askedChat("upload the source maps");
  // The first run had no key yet, and its note lists none and has the key box rule.
  const first = readJsonl(argsFile).find((a) => a.prompt === "upload the source maps");
  expect(first.env.SENTRY_AUTH_TOKEN).toBeNull();
  const note = (a: any) => a.args[a.args.indexOf("--append-system-prompt") + 1] as string;
  expect(note(first)).toContain("No keys are saved for this board yet.");
  expect(note(first)).toContain("ask_keys");

  const url = `${base}/${id}/key-cards/tu_keys`;
  const answer = { keys: { SENTRY_AUTH_TOKEN: KEY, NOT_ASKED: "ignored-value-123456" } };
  // User only; no box with that id; no key given.
  expect((await d.api("POST", url, answer)).status).toBe(403);
  expect((await phone(d, "POST", url, answer, { "x-ckanban-run": `${SLUG}/x` })).status).toBe(403);
  expect((await phone(d, "POST", `${base}/${id}/key-cards/tu_none`, answer)).status).toBe(404);
  expect((await phone(d, "POST", url, { keys: { SENTRY_AUTH_TOKEN: "  " } })).status).toBe(400);

  const runsBefore = readJsonl(argsFile).length;
  const r = await phone(d, "POST", url, answer);
  expect(r.status).toBe(202);
  expect(r.text).not.toContain(KEY);
  expect(r.data.keyCards.tu_keys).toMatchObject({ saved: ["SENTRY_AUTH_TOKEN"] });
  expect((await phone(d, "POST", url, answer)).status).toBe(409);

  // Saved as this board's key, in the same store as a ticket's key box; only the names the box asked for.
  const passes = (await d.api("GET", "/api/passes")).data.passes;
  expect(passes.find((p: any) => p.board === SLUG)).toMatchObject({ kind: "key", envName: "SENTRY_AUTH_TOKEN" });
  expect(JSON.stringify(passes)).not.toContain("NOT_ASKED");

  // The chat carries on in a new run with the key in its environment; its message and note name it, never the value.
  const next = await until(() => readJsonl(argsFile).slice(runsBefore).find((a) => a.env?.SENTRY_AUTH_TOKEN), 20_000, "the run after Save");
  expect(next.env.SENTRY_AUTH_TOKEN).toBe(KEY);
  expect(next.prompt).toContain("$SENTRY_AUTH_TOKEN (Sentry auth token)");
  expect(note(next)).toContain("$SENTRY_AUTH_TOKEN");
  expect(JSON.stringify(next.args) + next.prompt).not.toContain(KEY);

  // The answer stays on the chat after a reload.
  await idle(id);
  const again = (await d.api("GET", `${base}/${id}`)).data;
  expect(again.keyCards.tu_keys).toMatchObject({ saved: ["SENTRY_AUTH_TOKEN"] });
  expect(JSON.stringify(again)).not.toContain(KEY);
});

test("the Connect box in a quick chat: Connected and Skip are kept and the chat carries on", async () => {
  const id = await askedChat("find the invoice");
  const url = `${base}/${id}/connect-cards/tu_connect`;
  expect((await d.api("POST", url, { state: "connected" })).status).toBe(403);
  expect((await phone(d, "POST", url, { state: "maybe" })).status).toBe(400);
  expect((await phone(d, "POST", `${base}/${id}/connect-cards/tu_none`, { state: "connected" })).status).toBe(404);

  let runsBefore = readJsonl(argsFile).length;
  const r = await phone(d, "POST", url, { state: "connected" });
  expect(r.status).toBe(202);
  expect(r.data.connectCards.tu_connect).toMatchObject({ state: "connected", service: "claude.ai Gmail" });
  expect((await phone(d, "POST", url, { state: "skipped" })).status).toBe(409);
  const next = await until(() => readJsonl(argsFile).slice(runsBefore).find((a) => a.prompt?.includes("is connected")), 20_000, "the run after Connected");
  expect(next.prompt).toContain("Gmail is connected.");
  expect(next.prompt).toContain('hidden="resume"');
  await idle(id);
  expect((await d.api("GET", `${base}/${id}`)).data.connectCards.tu_connect.state).toBe("connected");
  // The board's "carry on" message is never shown as the user's.
  const conv = (await d.api("GET", `${base}/${id}/conversation`)).data;
  expect(conv.entries.filter((e: any) => e.role === "user" && /is connected/.test(e.text ?? ""))).toEqual([]);

  const other = await askedChat("find another invoice");
  runsBefore = readJsonl(argsFile).length;
  const s = await phone(d, "POST", `${base}/${other}/connect-cards/tu_connect`, { state: "skipped" });
  expect(s.status).toBe(202);
  expect(s.data.connectCards.tu_connect).toMatchObject({ state: "skipped" });
  const after = await until(() => readJsonl(argsFile).slice(runsBefore).find((a) => a.prompt?.includes("skipped connecting")), 20_000, "the run after Skip");
  expect(after.prompt).toContain("I skipped connecting Gmail. Carry on without it");
  await idle(other);
});

test("the Connect box in a quick chat: a message the user sends while it waits closes it, and a late answer is refused", async () => {
  const id = await askedChat("find a third invoice");
  const sent = await phone(d, "POST", `${base}/${id}/messages`, { text: "never mind, use the PDF" });
  expect(sent.status).toBe(200);
  expect(sent.data.connectCards.tu_connect).toMatchObject({ state: "carried", service: "claude.ai Gmail" });
  const late = await phone(d, "POST", `${base}/${id}/connect-cards/tu_connect`, { state: "connected" });
  expect(late.status).toBe(409);
  expect(late.data.error).toContain("you carried on in the chat");
  // The key box stays open: it can still be answered.
  await idle(id);
  expect((await phone(d, "POST", `${base}/${id}/key-cards/tu_keys`, { self: true })).status).toBe(202);
  await idle(id);
});

test("a front desk chat has no boxes: its answers are refused", async () => {
  const chats = join(d.home, "profiles", SLUG, "chats");
  mkdirSync(chats, { recursive: true });
  const at = new Date().toISOString();
  writeFileSync(join(chats, "desk1.json"), JSON.stringify({
    id: "desk1", sessionId: crypto.randomUUID(), title: null, firstMessage: "hi", createdAt: at, updatedAt: at, started: false,
    ticketId: null, error: null, frontDesk: { chatId: 1 },
  }, null, 2) + "\n");
  const k = await phone(d, "POST", `${base}/desk1/key-cards/tu_keys`, { keys: { SENTRY_AUTH_TOKEN: KEY } });
  expect(k.status).toBe(403);
  expect(k.data.error).toContain("front desk");
  expect((await phone(d, "POST", `${base}/desk1/connect-cards/tu_connect`, { state: "connected" })).status).toBe(403);
});

test("ask_keys works in a quick chat and is refused for the Telegram front desk", async () => {
  const quick = await startMcp(d, { env: { CKANBAN_QUICK_CHAT: `${SLUG}/abc1` } });
  const desk = await startMcp(d, { env: { CKANBAN_QUICK_CHAT: `${SLUG}/desk1`, CKANBAN_FRONTDESK: `${SLUG}/desk1/secret` } });
  try {
    const ask = { keys: [{ envName: "NEW_TOKEN", label: "New token" }], reason: "to call the API" };
    const a = await quick.call("ask_keys", ask);
    expect(a.isError).toBe(false);
    expect(a.text).toStartWith("Shown to the user as a key box.");
    // A key already saved for the chat's board is not asked again.
    const saved = await quick.call("ask_keys", { keys: [{ envName: "SENTRY_AUTH_TOKEN", label: "Sentry" }], reason: "r" });
    expect(saved.isError).toBe(true);
    expect(saved.text).toStartWith("No box shown.");
    const b = await desk.call("ask_keys", ask);
    expect(b.isError).toBe(true);
    expect(b.text).toContain("The Telegram front desk can't show a key box");
    const c = await desk.call("ask_connection", { service: "claude.ai Gmail", reason: "To read mail." });
    expect(c.isError).toBe(true);
    expect(c.text).toContain("The Telegram front desk can't show a Connect box");
    const f = await desk.call("backup_file", { path: "/tmp/x.env" });
    expect(f.isError).toBe(true);
  } finally {
    await quick.close();
    await desk.close();
  }
});

test("Make ticket carries the chat's answered boxes: the ticket's chat shows them answered and takes no second answer", async () => {
  const id = await askedChat("upload maps, then make a ticket");
  expect((await phone(d, "POST", `${base}/${id}/key-cards/tu_keys`, { self: true })).status).toBe(202);
  await idle(id);
  expect((await phone(d, "POST", `${base}/${id}/connect-cards/tu_connect`, { state: "skipped" })).status).toBe(202);
  await idle(id);

  const made = await phone(d, "POST", `${base}/${id}/ticket`, {});
  expect(made.status).toBe(201);
  const tid = made.data.ticket.id as string;
  // The same shape the ticket's own box routes write.
  const t = (await d.api("GET", `/api/profiles/${SLUG}/tickets/${tid}`)).data;
  expect(t.keyCards.tu_keys).toMatchObject({ saved: [], self: true });
  expect(t.connectCards.tu_connect).toMatchObject({ state: "skipped", service: "claude.ai Gmail" });
  // A second answer in the ticket's chat is refused, and the quick chat takes none either.
  const again = await phone(d, "POST", `/api/profiles/${SLUG}/tickets/${tid}/key-cards/tu_keys`, { keys: { SENTRY_AUTH_TOKEN: KEY } });
  expect(again.status).toBe(409);
  expect((await phone(d, "POST", `/api/profiles/${SLUG}/tickets/${tid}/connect-cards/tu_connect`, { state: "connected" })).status).toBe(409);
  expect((await phone(d, "POST", `${base}/${id}/key-cards/tu_keys`, { self: true })).status).toBe(409);
});

test("a box answer on a chat whose Claude account ran out starts no run on another account: the chat keeps the refusal and the offer", async () => {
  const id = await askedChat("answer me later");
  // After the box showed, A runs out of usage; B is signed in.
  const accounts = { accounts: [{ id: "default", name: "A" }, { id: "b", name: "B" }], active: "default", chrome: "default", home: "default", auto: true, out: { default: Date.now() + 3 * 3_600_000 } };
  mkdirSync(join(d.home, "claude-accounts", "b"), { recursive: true });
  writeFileSync(join(d.home, "claude-accounts", "b", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "x" } }));
  writeFileSync(join(d.home, "claude-accounts.json"), JSON.stringify(accounts, null, 2));
  try {
    const runs = () => readJsonl(argsFile).filter((a: any) => !a.side && !a.args.includes("/context")).length;
    const before = runs();
    expect((await phone(d, "POST", `${base}/${id}/key-cards/tu_keys`, { self: true })).status).toBe(202);
    const c = await until(async () => {
      const v = (await d.api("GET", `${base}/${id}`)).data;
      return v && !v.running && v.error ? v : null;
    }, 20_000, "the refusal on the chat");
    expect(c.error).toMatch(/^Claude A is out of usage until .+\.$/);
    expect(c.accountBlock).toMatchObject({ error: c.error, code: "account-out", ai: "claude:default", offer: { ai: "claude:b", account: "b", letter: "B", name: "Claude B" } });
    expect(typeof c.accountBlock.until).toBe("string");
    expect(c.accountBlock.unsent).toContain('hidden="resume"');
    expect(runs()).toBe(before);
  } finally {
    rmSync(join(d.home, "claude-accounts.json"), { force: true });
  }
});
