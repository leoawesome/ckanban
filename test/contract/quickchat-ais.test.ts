// Outside-in contract: quick chats on any AI and the floating AIs list (contracts/api.md "Quick chats" and "Floating
// AIs", data-files.md `floating-ais.json`). Each chat has an `ai` (a Claude account, Codex, Gemini or Grok); a chat with
// none counts as Claude A; a Claude chat runs on its own account and is refused, with an offer of another account,
// when that one is out of usage; Codex chats get full access. The user is the owner's phone (phone.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";

let d: Daemon;
const SLUG = "ais";
const base = `/api/profiles/${SLUG}/chats`;
const chatsDir = () => join(d.home, "profiles", SLUG, "chats");
const user = (method: string, path: string, b?: unknown) => phone(d, method, path, b);
const floatingFile = () => join(d.home, "floating-ais.json");

beforeAll(async () => {
  d = await startDaemon({
    // FAKE_TRANSCRIPT: replies are saved in the transcript, so a chat's next reply resumes its conversation.
    env: { FAKE_ENV_KEYS: "CLAUDE_CONFIG_DIR", FAKE_ENV_PREFIXES: "CKANBAN_QUICK_CHAT", FAKE_TRANSCRIPT: "1" },
    before: ({ home, claudeDir }) => {
      writeRemoteJson(home, true);
      // Three Claude accounts: B is out of usage for three hours, C is signed in (its credentials file; the test
      // daemon never reads the Keychain).
      const accounts = { accounts: [{ id: "default", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }], active: "default", chrome: "default", home: "default", auto: true, out: { b: Date.now() + 3 * 3_600_000 } };
      writeFileSync(join(home, "claude-accounts.json"), JSON.stringify(accounts, null, 2));
      for (const id of ["b", "c"]) {
        mkdirSync(join(home, "claude-accounts", id), { recursive: true });
        writeFileSync(join(home, "claude-accounts", id, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "x" } }));
        // History is shared with A's folder, as adding an account on the board links it.
        mkdirSync(join(claudeDir, "projects"), { recursive: true });
        symlinkSync(join(claudeDir, "projects"), join(home, "claude-accounts", id, "projects"));
      }
    },
  });
  expect((await d.api("POST", "/api/profiles", { name: "AIs", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const calls = (): any[] => (existsSync(d.env.FAKE_ARGS_FILE) ? readJsonl(d.env.FAKE_ARGS_FILE) : []);
// Replies only: not the Context panel's check after each reply (`-p /context`).
const runsOf = (id: string) => calls().filter((c) => !c.side && !c.args.includes("/context") && (c.env?.CKANBAN_QUICK_CHAT ?? "") === `${SLUG}/${id}`);
const idle = (id: string, n = 1) => until(async () => {
  const c = (await d.api("GET", `${base}/${id}`)).data;
  return c && !c.running && runsOf(id).length >= n ? c : null;
}, 20_000, `chat ${id} to finish reply ${n}`);
const chatFiles = () => (existsSync(chatsDir()) ? readdirSync(chatsDir()).filter((f) => /^[a-z0-9]+\.json$/.test(f)) : []);

describe("floating AIs", () => {
  test("a run, a huddle helper or a remote agent can't read or change them", async () => {
    const callers: Record<string, string>[] = [{ "x-ckanban-run": `${SLUG}/t_1` }, { "x-ckanban-huddle-agent": "h_1" }];
    for (const h of callers) {
      expect((await d.api("GET", "/api/floating-ais", undefined, h)).status).toBe(403);
      expect((await d.api("PUT", "/api/floating-ais", { off: ["codex"] }, h)).status).toBe(403);
    }
    expect(existsSync(floatingFile())).toBe(false);
  });

  test("every AI on this Mac floats by default, Claude accounts first in their list order", async () => {
    const r = await d.api("GET", "/api/floating-ais");
    expect(r.status).toBe(200);
    const ids = r.data.ais.map((a: any) => a.id);
    expect(ids.slice(0, 4)).toEqual(["claude:default", "claude:b", "claude:c", "codex"]);
    expect(r.data.ais.every((a: any) => a.floating === true && a.installed === true)).toBe(true);
    expect(r.data.ais[1]).toMatchObject({ id: "claude:b", kind: "claude", name: "Claude B", account: "b", letter: "B" });
    expect(r.data.ais[3]).toMatchObject({ id: "codex", kind: "codex", name: "Codex", account: null, letter: null });
    expect(existsSync(floatingFile())).toBe(false);
  });

  test("the user's PUT saves only the choice; bad ids are refused; ids not on this Mac keep their choice", async () => {
    writeFileSync(floatingFile(), JSON.stringify({ off: ["claude:zz"], order: ["claude:zz"] }, null, 2) + "\n");
    const r = await user("PUT", "/api/floating-ais", { off: ["codex"], order: ["claude:c", "codex"] });
    expect(r.status).toBe(200);
    expect(r.data.ais.map((a: any) => a.id).slice(0, 4)).toEqual(["claude:c", "codex", "claude:default", "claude:b"]);
    expect(r.data.ais.find((a: any) => a.id === "codex").floating).toBe(false);
    expect(r.data.ais.some((a: any) => a.id === "claude:zz")).toBe(false);
    const raw = readFileSync(floatingFile(), "utf8");
    expect(JSON.parse(raw)).toEqual({ off: ["codex", "claude:zz"], order: ["claude:c", "codex", "claude:zz"] });
    expect(raw).toBe(JSON.stringify(JSON.parse(raw), null, 2) + "\n");
    for (const bad of [{ off: ["openai"] }, { off: "codex" }, { order: ["claude:../../x"] }, [1]]) {
      const b = await user("PUT", "/api/floating-ais", bad);
      expect({ bad, status: b.status }).toEqual({ bad, status: 400 });
    }
    expect(readFileSync(floatingFile(), "utf8")).toBe(raw);
    // A list left out stays; GET answers the same.
    expect((await user("PUT", "/api/floating-ais", { off: [] })).status).toBe(200);
    expect(JSON.parse(readFileSync(floatingFile(), "utf8"))).toEqual({ off: ["claude:zz"], order: ["claude:c", "codex", "claude:zz"] });
    expect((await d.api("GET", "/api/floating-ais")).data.ais.every((a: any) => a.floating)).toBe(true);
  });
});

describe("quick chats on any AI", () => {
  let onC = "";

  test("an unknown AI is refused; a Claude account out of usage is refused with an offer and no chat is made", async () => {
    for (const ai of ["claude:zz", "openai", 5]) {
      const r = await user("POST", base, { text: "hi", ai });
      expect({ ai, status: r.status }).toEqual({ ai, status: 400 });
    }
    const r = await user("POST", base, { text: "hi", ai: "claude:b" });
    expect(r.status).toBe(409);
    expect(r.data).toMatchObject({ code: "account-out", ai: "claude:b", offer: { ai: "claude:default", account: "default", letter: "A", name: "Claude A" } });
    expect(r.data.error).toMatch(/^Claude B is out of usage until .+\.$/);
    expect(typeof r.data.until).toBe("string");
    expect(chatFiles()).toEqual([]);
  });

  test("a Claude chat runs on its own account, without Claude in Chrome on an account that isn't Chrome's", async () => {
    const r = await user("POST", base, { text: "hello C", ai: "claude:c" });
    expect(r.status).toBe(201);
    expect(r.data.ai).toBe("claude:c");
    onC = r.data.id;
    await idle(onC);
    const run = runsOf(onC).at(-1);
    expect(run.env.CLAUDE_CONFIG_DIR).toBe(join(d.home, "claude-accounts", "c"));
    expect(run.args).toContain("--no-chrome");
  });

  test("a chat with no ai counts as Claude A in the list and runs there; ?ai= filters the list", async () => {
    const old = { id: "old1", sessionId: "11111111-2222-4333-8444-555555555555", title: "Old one", firstMessage: "old", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", started: false, ticketId: null, error: null };
    writeFileSync(join(chatsDir(), "old1.json"), JSON.stringify(old, null, 2) + "\n");
    const onA = (await d.api("GET", `${base}?ai=claude:default`)).data.map((c: any) => c.id);
    expect(onA).toEqual(["old1"]);
    const page = (await d.api("GET", `${base}?ai=${encodeURIComponent("claude:c")}&limit=10`)).data;
    expect(page.chats.map((c: any) => c.id)).toEqual([onC]);
    expect(page.next).toBeNull();
    expect((await d.api("GET", `${base}?ai=codex`)).data).toEqual([]);
    expect((await d.api("GET", base)).data.length).toBe(2);
    const m = await user("POST", `${base}/old1/messages`, { text: "carry on" });
    expect(m.status).toBe(200);
    await idle("old1");
    expect(runsOf("old1").at(-1).env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
  });

  test("moving a chat to an account that is out is refused at the next message; Continue on A keeps the conversation", async () => {
    const before = (await d.api("GET", `${base}/${onC}`)).data;
    const p = await user("PATCH", `${base}/${onC}`, { ai: "claude:b" });
    expect(p.status).toBe(200);
    expect(p.data).toMatchObject({ ai: "claude:b", title: before.title });
    const m = await user("POST", `${base}/${onC}/messages`, { text: "next" });
    expect(m.status).toBe(409);
    expect(m.data).toMatchObject({ code: "account-out", offer: { ai: "claude:default" } });
    expect(runsOf(onC)).toHaveLength(1);
    expect((await user("PATCH", `${base}/${onC}`, { ai: "claude:default" })).status).toBe(200);
    expect((await user("POST", `${base}/${onC}/messages`, { text: "next" })).status).toBe(200);
    const after = await idle(onC, 2);
    expect(after.sessionId).toBe(before.sessionId);
    expect(runsOf(onC).at(-1).env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
    expect(runsOf(onC).at(-1).args).toContain("--resume");
  });

  test("bad PATCHes are refused and change nothing", async () => {
    for (const ai of ["claude:zz", 3]) expect((await user("PATCH", `${base}/${onC}`, { ai })).status).toBe(400);
    expect((await d.api("PATCH", `${base}/${onC}`, { ai: "codex" }, { "x-ckanban-run": `${SLUG}/t_1` })).status).toBe(403);
    expect((await d.api("GET", `${base}/${onC}`)).data.ai).toBe("claude:default");
  });

  test("moving a chat to Codex starts a fresh conversation with full access; the old one stays listed", async () => {
    const before = (await d.api("GET", `${base}/${onC}`)).data;
    expect((await user("PATCH", `${base}/${onC}`, { ai: "codex" })).status).toBe(200);
    const starts = () => (readJsonl(d.env.FAKE_CODEX_LOG) as any[]).filter((l) => l.method === "thread/start");
    const n = existsSync(d.env.FAKE_CODEX_LOG) ? starts().length : 0;
    expect((await user("POST", `${base}/${onC}/messages`, { text: "on codex" })).status).toBe(200);
    await until(() => existsSync(d.env.FAKE_CODEX_LOG) && starts().length > n, 20_000, "a Codex thread");
    expect(starts().at(-1).params.sandbox).toBe("danger-full-access");
    const c = await until(async () => {
      const v = (await d.api("GET", `${base}/${onC}`)).data;
      return v.running ? null : v;
    }, 20_000, "the Codex reply");
    expect(c.provider).toBe("codex");
    expect(c.sessionId).not.toBe(before.sessionId);
    expect(c.earlierSessions.map((e: any) => e.sessionId)).toContain(before.sessionId);
  });
});
