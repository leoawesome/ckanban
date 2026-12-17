// Outside-in contract: quick chats with any teammate and the floating faces (contracts/api.md "Quick chats" and
// "Floating chats", data-files.md `floating-ais.json`). One Claude for every account: each reply runs on an account with
// usage left, also when one runs out in the middle of a chat; a teammate pinned to an account stays on it; with none
// left the chat says until when. Codex chats get full access. The user is the owner's phone (phone.ts).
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

/** Accounts A, B and C; `out`: hours till the ones out of usage are back. */
const setAccounts = (home: string, out: Record<string, number>, active = "default") => {
  const until = Object.fromEntries(Object.entries(out).map(([k, h]) => [k, Date.now() + h * 3_600_000]));
  const accounts = { accounts: [{ id: "default", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }], active, chrome: "default", home: "default", auto: true, out: until };
  writeFileSync(join(home, "claude-accounts.json"), JSON.stringify(accounts, null, 2));
};

beforeAll(async () => {
  d = await startDaemon({
    // FAKE_TRANSCRIPT: replies are saved in the transcript, so a chat's next reply resumes its conversation.
    env: { FAKE_ENV_KEYS: "CLAUDE_CONFIG_DIR", FAKE_ENV_PREFIXES: "CKANBAN_QUICK_CHAT", FAKE_TRANSCRIPT: "1" },
    before: ({ home, claudeDir }) => {
      writeRemoteJson(home, true);
      // Three Claude accounts: B is out of usage for three hours, C is signed in (its credentials file; the test
      // daemon never reads the Keychain).
      setAccounts(home, { b: 3 });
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
  // A teammate on Claude's account C only, and one on Codex.
  for (const t of [{ name: "rex", label: "Rex", prompt: "Check every sum twice.", provider: "claude", model: "opus", account: "c" }, { name: "dot", label: "Dot", prompt: "Draw it.", provider: "codex" }]) {
    expect((await user("POST", `/api/profiles/${SLUG}/huddle-presets`, t)).status).toBe(201);
  }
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

const configDir = (id: string) => (id === "default" ? d.env.CLAUDE_CONFIG_DIR : join(d.home, "claude-accounts", id));
const lastRun = (id: string) => runsOf(id).at(-1);
const conversation = async (id: string) => (await d.api("GET", `${base}/${id}/conversation`)).data.entries as any[];

describe("floating faces", () => {
  const list = async (q = `?profile=${SLUG}`) => (await d.api("GET", `/api/floating-ais${q}`)).data.ais as any[];
  const short = (ais: any[]) => ais.map((a) => `${a.id}${a.floating ? "" : "-"}`);
  const saved = () => JSON.parse(readFileSync(floatingFile(), "utf8"));
  const others = (ids: string[]) => ids.filter((i) => !/^(gemini|grok)/.test(i));

  test("a run, a huddle helper or a remote agent can't read or change them", async () => {
    const callers: Record<string, string>[] = [{ "x-ckanban-run": `${SLUG}/t_1` }, { "x-ckanban-huddle-agent": "h_1" }];
    for (const h of callers) {
      expect((await d.api("GET", "/api/floating-ais", undefined, h)).status).toBe(403);
      expect((await d.api("PUT", "/api/floating-ais", { off: ["codex"] }, h)).status).toBe(403);
    }
    expect(existsSync(floatingFile())).toBe(false);
  });

  test("one Claude for every account, the other AIs, then the board's teammates, off at first", async () => {
    const ais = await list();
    expect(others(short(ais))).toEqual(["claude", "codex", "teammate:dot-", "teammate:rex-"]);
    expect(ais[0]).toMatchObject({ id: "claude", kind: "claude", account: null, letter: null, installed: true, canWork: true });
    expect(ais.find((a) => a.id === "teammate:rex")).toMatchObject({ kind: "claude", teammate: "rex", name: "Rex", does: "Check every sum twice.", account: "c", letter: "C", canWork: true, restsTill: null });
    expect(ais.find((a) => a.id === "teammate:dot")).toMatchObject({ kind: "codex", teammate: "dot", name: "Dot", account: null });
    // Without a board: the AIs alone.
    expect(others(short(await list("")))).toEqual(["claude", "codex"]);
    expect(existsSync(floatingFile())).toBe(false);
  });

  test("a file of an older version: Claude sits where its first face was, off only when every account was", async () => {
    const A = "claude:default", B = "claude:b", C = "claude:c";
    for (const [off, order, want] of [
      [[A], ["codex", C, "grok", A], ["codex", "claude"]],
      [[A, B, C], ["codex", B, A, C], ["codex", "claude-"]],
      [["codex", B, C], [B, "codex"], ["claude", "codex-"]],
    ] as const) {
      writeFileSync(floatingFile(), JSON.stringify({ off, order }, null, 2) + "\n");
      expect({ off, shown: others(short(await list())).slice(0, 2) }).toEqual({ off, shown: [...want] });
    }
  });

  test("the user's PUT saves only the choice, readable for an older version; bad ids are refused; unknown ids stay", async () => {
    writeFileSync(floatingFile(), JSON.stringify({ off: ["claude:zz", "new-ai"], order: ["claude:zz", "new-ai"] }, null, 2) + "\n");
    const r = await user("PUT", `/api/floating-ais?profile=${SLUG}`, { off: ["codex"], on: ["teammate:rex"], order: ["teammate:rex", "codex", "claude"] });
    expect(r.status).toBe(200);
    expect(short(r.data.ais).slice(0, 3)).toEqual(["teammate:rex", "codex-", "claude"]);
    const raw = readFileSync(floatingFile(), "utf8");
    expect(saved().off).toEqual(["codex", "new-ai", "claude:zz"]);
    expect(saved().on).toEqual(["teammate:rex"]);
    expect(saved().order).toEqual(["teammate:rex", "codex", "claude", "claude:zz", "claude:default", "claude:b", "claude:c", "new-ai"]);
    expect(raw).toBe(JSON.stringify(JSON.parse(raw), null, 2) + "\n");
    for (const bad of [{ off: ["openai"] }, { off: "codex" }, { order: ["claude:../../x"] }, { on: ["teammate:../x"] }, [1]]) {
      const b = await user("PUT", "/api/floating-ais", bad);
      expect({ bad, status: b.status }).toEqual({ bad, status: 400 });
    }
    expect(readFileSync(floatingFile(), "utf8")).toBe(raw);
    // A list left out stays; a save for another board (none here) keeps this board's teammates.
    expect((await user("PUT", "/api/floating-ais", { off: ["claude"] })).status).toBe(200);
    expect(saved().off).toEqual(expect.arrayContaining(["claude", "claude:default", "claude:b", "claude:c"]));
    expect(short(await list()).slice(0, 3)).toEqual(["teammate:rex", "codex", "claude-"]);
    expect((await user("PUT", "/api/floating-ais", { off: [] })).status).toBe(200);
    expect(short(await list())).toContain("claude");
  });
});

describe("quick chats with any teammate", () => {
  let onClaude = "";

  test("an unknown AI or teammate is refused and no chat is made", async () => {
    for (const ai of ["claude:zz", "openai", "teammate:nobody", "teammate:main", 5]) {
      const r = await user("POST", base, { text: "hi", ai });
      expect({ ai, status: r.status }).toEqual({ ai, status: 400 });
    }
    expect(chatFiles()).toEqual([]);
  });

  test("a Claude chat runs on the account new runs use, and says which", async () => {
    const r = await user("POST", base, { text: "hello", ai: "claude" });
    expect(r.status).toBe(201);
    expect(r.data).toMatchObject({ face: "claude" });
    onClaude = r.data.id;
    const c = await idle(onClaude);
    expect(lastRun(onClaude).env.CLAUDE_CONFIG_DIR).toBe(configDir("default"));
    expect(c.claudeAccount).toEqual({ id: "default", name: "A" });
  });

  test("chats made on either account are one list, newest first, and their files stay as they were", async () => {
    const old = (id: string, day: string, more: object) => {
      const f = join(chatsDir(), `${id}.json`);
      writeFileSync(f, JSON.stringify({ id, sessionId: crypto.randomUUID(), title: id, firstMessage: "old", createdAt: day, updatedAt: day, started: false, ticketId: null, error: null, ...more }, null, 2) + "\n");
      return [f, readFileSync(f, "utf8")] as const;
    };
    const files = [old("olda", "2026-01-01T00:00:00.000Z", {}), old("oldb", "2026-01-03T00:00:00.000Z", { ai: "claude:b" }), old("olda2", "2026-01-02T00:00:00.000Z", { ai: "claude:default" })];
    const want = [onClaude, "oldb", "olda2", "olda"];
    // `claude:b`: a page opened before the upgrade.
    for (const ai of ["claude", "claude:b"]) expect((await d.api("GET", `${base}?ai=${ai}`)).data.map((c: any) => c.id)).toEqual(want);
    const p1 = (await d.api("GET", `${base}?ai=claude&limit=2`)).data;
    expect(p1.chats.map((c: any) => c.id)).toEqual(want.slice(0, 2));
    const p2 = (await d.api("GET", `${base}?ai=claude&limit=2&before=${encodeURIComponent(p1.next)}`)).data;
    expect([p2.chats.map((c: any) => c.id), p2.next]).toEqual([want.slice(2), null]);
    expect((await d.api("GET", `${base}?ai=codex`)).data).toEqual([]);
    for (const [f, text] of files) expect(readFileSync(f, "utf8")).toBe(text);
    // A chat of B's goes on although B is out: on the account new runs use.
    expect((await user("POST", `${base}/oldb/messages`, { text: "carry on" })).status).toBe(200);
    await idle("oldb");
    expect(lastRun("oldb").env.CLAUDE_CONFIG_DIR).toBe(configDir("default"));
  });

  test("an account that runs out in the middle of a reply: the same conversation goes on with the next one", async () => {
    const before = (await d.api("GET", `${base}/${onClaude}`)).data;
    expect((await user("POST", `${base}/${onClaude}/messages`, { text: "work [limit:7200]" })).status).toBe(200);
    const c = await idle(onClaude, 3);
    expect(c).toMatchObject({ sessionId: before.sessionId, error: null, claudeAccount: { id: "c", name: "C" } });
    const run = lastRun(onClaude);
    expect(run.env.CLAUDE_CONFIG_DIR).toBe(configDir("c"));
    expect(run.args).toContain("--resume");
    // Claude in Chrome only works on Chrome's account.
    expect(run.args).toContain("--no-chrome");
    const lines = (await conversation(onClaude)).filter((e) => e.kind === "board" && /goes on with/.test(e.text));
    expect(lines.map((l) => l.text)).toEqual([expect.stringMatching(/^Claude account A is out of usage until .+\. The chat goes on with Claude account C\.$/)]);
    // The board knows A is out, so tickets move on too.
    const accounts = JSON.parse(readFileSync(join(d.home, "claude-accounts.json"), "utf8"));
    expect([accounts.active, accounts.out.default > Date.now()]).toEqual(["c", true]);
  });

  test("a teammate's chat uses its words, model and account, and stays on that account", async () => {
    setAccounts(d.home, {});
    const r = await user("POST", base, { text: "check this", ai: "teammate:rex" });
    expect(r.status).toBe(201);
    const id = r.data.id;
    expect(r.data).toMatchObject({ face: "teammate:rex", teammate: "rex" });
    const c = await idle(id);
    const run = lastRun(id);
    expect(run.env.CLAUDE_CONFIG_DIR).toBe(configDir("c"));
    expect(run.args[run.args.indexOf("--append-system-prompt") + 1]).toContain("Check every sum twice.");
    expect(run.args[run.args.indexOf("--model") + 1]).toBe("opus");
    expect(c.claudeAccount).toEqual({ id: "c", name: "C" });
    expect((await d.api("GET", `${base}?ai=teammate:rex`)).data.map((x: any) => x.id)).toEqual([id]);
    // C is out: A and B aren't used.
    setAccounts(d.home, { c: 2 });
    const m = await user("POST", `${base}/${id}/messages`, { text: "next" });
    expect(m.status).toBe(409);
    expect(m.data).toMatchObject({ code: "account-out", ai: "teammate:rex", offer: null });
    expect(m.data.error).toMatch(/^Rex is resting: Claude account C is out of usage until .+\. Rex works on that account only\.$/);
    const rex = (await d.api("GET", `/api/floating-ais?profile=${SLUG}`)).data.ais.find((a: any) => a.id === "teammate:rex");
    expect(rex).toMatchObject({ canWork: false, restsTill: expect.any(String) });
    expect(runsOf(id)).toHaveLength(1);
  });

  test("every account out: a new chat and a message are refused with until when", async () => {
    setAccounts(d.home, { default: 3, b: 1, c: 2 });
    const n = chatFiles().length;
    for (const path of [base, `${base}/${onClaude}/messages`]) {
      const r = await user("POST", path, { text: "hi", ai: "claude" });
      expect(r.status).toBe(409);
      expect(r.data).toMatchObject({ code: "account-out", ai: "claude", offer: null });
      expect(r.data.error).toMatch(/ is resting: every Claude account is out of usage until .+\.$/);
      const inH = (Date.parse(r.data.until) - Date.now()) / 3_600_000;
      expect(inH > 0.9 && inH < 1.1).toBe(true);
    }
    expect(chatFiles().length).toBe(n);
    // The last one runs out in the middle of a reply: the chat keeps the words and what it would go on with.
    setAccounts(d.home, { default: 3, b: 3 }, "c");
    const k = runsOf(onClaude).length;
    expect((await user("POST", `${base}/${onClaude}/messages`, { text: "more [limit:7200]" })).status).toBe(200);
    const c = await idle(onClaude, k + 1);
    expect(c.error).toMatch(/ is resting: every Claude account is out of usage until /);
    expect(c.accountBlock).toMatchObject({ code: "account-out", error: c.error, unsent: expect.stringContaining('hidden="resume"') });
    setAccounts(d.home, {});
  });

  test("renaming a teammate keeps its chats with it; deleting it keeps them readable with the AI it ran on", async () => {
    const id = (await d.api("GET", `${base}?ai=teammate:rex`)).data[0].id;
    expect((await user("POST", `/api/profiles/${SLUG}/huddle-presets/rex/rename`, { name: "max" })).status).toBe(200);
    expect((await d.api("GET", `${base}?ai=teammate:max`)).data.map((x: any) => x.id)).toEqual([id]);
    expect((await d.api("GET", `/api/floating-ais?profile=${SLUG}`)).data.ais.find((a: any) => a.id === "teammate:max").floating).toBe(true);
    expect((await user("DELETE", `/api/profiles/${SLUG}/huddle-presets/max`)).status).toBe(200);
    const c = (await d.api("GET", `${base}/${id}`)).data;
    expect(c).toMatchObject({ face: "claude", goneTeammate: "Rex" });
    expect((await d.api("GET", `${base}?ai=claude`)).data.map((x: any) => x.id)).toContain(id);
    expect((await conversation(id)).some((e) => e.text === "check this")).toBe(true);
  });

  test("bad PATCHes are refused and change nothing", async () => {
    for (const ai of ["claude:zz", "teammate:nobody", 3]) expect((await user("PATCH", `${base}/${onClaude}`, { ai })).status).toBe(400);
    expect((await d.api("PATCH", `${base}/${onClaude}`, { ai: "codex" }, { "x-ckanban-run": `${SLUG}/t_1` })).status).toBe(403);
    expect((await d.api("GET", `${base}/${onClaude}`)).data.face).toBe("claude");
  });

  test("moving a chat to Codex starts a fresh conversation with full access; the old one stays listed", async () => {
    const before = (await d.api("GET", `${base}/${onClaude}`)).data;
    expect((await user("PATCH", `${base}/${onClaude}`, { ai: "codex" })).status).toBe(200);
    const starts = () => (readJsonl(d.env.FAKE_CODEX_LOG) as any[]).filter((l) => l.method === "thread/start");
    const n = existsSync(d.env.FAKE_CODEX_LOG) ? starts().length : 0;
    expect((await user("POST", `${base}/${onClaude}/messages`, { text: "on codex" })).status).toBe(200);
    await until(() => existsSync(d.env.FAKE_CODEX_LOG) && starts().length > n, 20_000, "a Codex thread");
    expect(starts().at(-1).params.sandbox).toBe("danger-full-access");
    const c = await until(async () => {
      const v = (await d.api("GET", `${base}/${onClaude}`)).data;
      return v.running ? null : v;
    }, 20_000, "the Codex reply");
    expect(c.provider).toBe("codex");
    expect(c.sessionId).not.toBe(before.sessionId);
    expect(c.earlierSessions.map((e: any) => e.sessionId)).toContain(before.sessionId);
  });
});
