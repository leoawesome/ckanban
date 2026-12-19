// Outside-in contract: the chat guest (contracts/api.md "Chat guests"). Editing cases use a task of a main ticket: the
// user's own tickets are main tickets, where a guest only reads (as their own AI doesn't edit). A message the user types in a ticket chat that
// names @codex, @claude or a teammate goes to that guest only: a guest turn is written, nothing is queued, steered or
// started on the ticket, and its AI and conversation stay as they are. The guest keeps its own conversation on the
// ticket (resumed on the next mention, started fresh once when its AI lost it), reads only that ticket through its Ask
// pass, has the rights of a run of that ticket (read only where its own AI is), and its answer reaches the ticket's AI once, with the user's next message.
// The fake Codex answers "Done: <message>"; the fake Claude answers too and, for a guest whose message says GUESTCALLS,
// calls the board's API with its pass first ("call" mode).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, CLI_CMD, FAKE_CLAUDE, until } from "./daemon";
import { fixtureBot } from "./huddle-bots";
import { rollBackTeam, startLegacyDaemon as startDaemon } from "./legacy-team";
import { readJsonl } from "./files";

const SLUG = "guests";
const P = `/api/profiles/${SLUG}`;
const T = (id: string) => `${P}/tickets/${id}`;
const dir = mkdtempSync(join(tmpdir(), "ck-contract-guest-"));
const calls = join(dir, "calls.json");
const out = join(dir, "call-out.jsonl");
const codexArgv = join(dir, "codex-argv.jsonl");
/** While this file exists, a ticket's own claude dies before it reads its prompt. */
const failFlag = join(dir, "fail");
let d: Daemon;

beforeAll(async () => {
  writeFileSync(calls, "[]");
  d = await startDaemon({ env: { FAKE_CALLS_FILE: calls, FAKE_CALL_OUT: out, FAKE_CALL_MATCH: "GUESTCALLS", FAKE_ENV_PREFIXES: "CKANBAN_", FAKE_CODEX_ARGV: codexArgv, FAKE_CODEX_MCP: "ckanban,my-notes" },
    stubs: { claude: `#!/bin/sh\nif [ -f "${failFlag}" ] && [ -n "$CKANBAN_TICKET" ]; then echo "boom: could not start" >&2; exit 1; fi\nexec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n` } });
  expect((await d.api("POST", "/api/profiles", { name: "Guests", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

const ticket = async (id: string) => (await d.api("GET", T(id))).data;
const create = async (body: Record<string, unknown>) => {
  const r = await d.api("POST", `${P}/tickets`, { body: "Paging for the shelf.", status: "review", ...body });
  expect(r.status).toBe(201);
  return r.data;
};
const guests = async (id: string) => (await d.api("GET", `${T(id)}/guests`)).data;
const turnOf = async (id: string, turn: string) => (await guests(id)).turns.find((t: any) => t.id === turn);
const settled = (id: string, turn: string, ms = 30_000) => until(async () => {
  const t = await turnOf(id, turn);
  return t && ["done", "failed", "cut"].includes(t.status) ? t : null;
}, ms, `guest turn ${turn}`);
/**
 * A request a guest's program sends without its pass makes the daemon look up the caller with lsof and ps
 * (`from_guest` in rust/src/guard.rs): a first try of up to 3 s, then once more with up to 10 s. In a full parallel
 * test run each look often takes a few seconds (see MANY_USER_REQUESTS_MS in user-browser.ts), so a guest script
 * waits for such an answer up to `GUEST_CALL_S`, and the tests below allow for several of them in a row.
 */
const GUEST_CALL_S = 20;
const codexLog = (): any[] => (existsSync(d.env.FAKE_CODEX_LOG) ? readJsonl(d.env.FAKE_CODEX_LOG) : []);
const launches = (): any[] => (existsSync(d.env.FAKE_ARGS_FILE) ? readJsonl(d.env.FAKE_ARGS_FILE) : []);
const ticketRuns = (id: string) => launches().filter((l) => l.env?.CKANBAN_TICKET === `${SLUG}/${id}`);
const say = async (id: string, text: string) => {
  const r = await d.api("POST", `${T(id)}/chat`, { text });
  expect(r.status).toBe(202);
  return r.data;
};

describe("a guest in a ticket chat", () => {
  let feature: any;
  let t: any;
  let first: any;
  /** A ticket with Codex at its desk, where Claude can visit. */
  let codexDesk: any;

  test("an @codex message makes a guest turn and nothing on the ticket", async () => {
    // The user's own new ticket is a main ticket, which doesn't edit; its task does, so the guest may edit there.
    feature = await create({ title: "Shelf feature" });
    t = await create({ title: "Shelf paging", partOf: feature.id });
    const before = await ticket(t.id);
    const v = await say(t.id, "@codex what does README.md say?");
    expect(v.guestTurn).toMatch(/^g_/);
    // The user's line is in the stub at once; nothing was queued or started for the ticket's AI.
    expect(v.guestTurns.find((x: any) => x.id === v.guestTurn)).toMatchObject({ key: "codex", kind: "ai", ai: "codex", askedBy: "user", text: "@codex what does README.md say?" });
    expect(v.queued ?? []).toEqual([]);
    expect(v.running).toBeFalsy();
    first = await settled(t.id, v.guestTurn);
    expect(first).toMatchObject({ status: "done", plan: true, readOnly: false, resumed: false, notePending: true });
    expect(first.answer).toContain("Done:");
    expect(first.statusLine).toBe("Claude gets Codex's answer with your next message.");
    const after = await ticket(t.id);
    for (const k of ["sessionId", "provider", "conversationProvider", "model", "status"]) expect(after[k]).toEqual(before[k]);
    expect(after.queued ?? []).toEqual([]);
    expect(ticketRuns(t.id)).toEqual([]);
    // The guest ran on Codex's own provider with this ticket's Ask pass, with the rights a run of this ticket gets on
    // Codex (a task: full access; only git's guest hooks keep it from saving or pushing).
    const start = codexLog().find((l) => l.method === "thread/start" && JSON.stringify(l.params).includes(`"CKANBAN_ASK":"${SLUG}/${t.id}/`));
    expect(start).toBeTruthy();
    expect(start.params.sandbox).toBe("danger-full-access");
    expect(start.params.permissions).toBeUndefined();
    expect(JSON.stringify(start.params)).not.toContain("CKANBAN_TICKET");
    const desk = (await guests(t.id)).guests.find((g: any) => g.key === "codex");
    expect(desk).toMatchObject({ kind: "ai", ai: "codex", sessionStarted: true, turns: 1 });
    expect(desk.sessionId).not.toBe(after.sessionId ?? null);
  }, 60_000);

  test("the second mention resumes the guest's own conversation", async () => {
    const desk = (await guests(t.id)).guests.find((g: any) => g.key === "codex");
    const v = await say(t.id, "@codex and what about the shelf?");
    const turn = await settled(t.id, v.guestTurn);
    expect(turn).toMatchObject({ status: "done", resumed: true });
    expect(codexLog().some((l) => l.method === "thread/resume" && l.params.threadId === desk.sessionId)).toBe(true);
    expect((await guests(t.id)).guests.find((g: any) => g.key === "codex")).toMatchObject({ sessionId: desk.sessionId, turns: 2 });
  }, 60_000);

  test("a conversation its AI lost starts fresh once", async () => {
    const desk = (await guests(t.id)).guests.find((g: any) => g.key === "codex");
    writeFileSync(d.env.FAKE_CODEX_STATE, JSON.stringify({ lost: [desk.sessionId] }));
    try {
      const starts = codexLog().filter((l) => l.method === "thread/start").length;
      const v = await say(t.id, "@codex one more look");
      const turn = await settled(t.id, v.guestTurn);
      expect(turn.status).toBe("done");
      expect(turn.statusLine).toBe("Claude gets Codex's answer with your next message.");
      expect(codexLog().filter((l) => l.method === "thread/start").length).toBe(starts + 1);
      const now = (await guests(t.id)).guests.find((g: any) => g.key === "codex");
      expect(now.sessionId).not.toBe(desk.sessionId);
      expect(now.sessionStarted).toBe(true);
    } finally {
      writeFileSync(d.env.FAKE_CODEX_STATE, "{}");
    }
  }, 60_000);

  test("the answers reach the ticket's AI once, with the user's next message", async () => {
    const pending = (await guests(t.id)).turns.filter((x: any) => x.notePending);
    expect(pending.length).toBe(3);
    await say(t.id, "hello, carry on");
    const run = await until(() => ticketRuns(t.id)[0], 30_000, "the ticket's own run");
    const prompt = JSON.stringify(run.prompt);
    expect(prompt).toContain("Visitors in this chat");
    expect(prompt).toContain("@codex on ");
    expect(prompt).toContain("Done:");
    await until(async () => {
      const x = await ticket(t.id);
      return x.outcome && !x.running ? x : null;
    }, 30_000, "the run's end");
    expect((await guests(t.id)).turns.every((x: any) => x.notePending === false && x.noteAt)).toBe(true);
    await say(t.id, "and again");
    await until(() => ticketRuns(t.id)[1], 30_000, "the ticket's next run");
    expect(JSON.stringify(ticketRuns(t.id)[1].prompt)).not.toContain("Visitors in this chat");
  }, 90_000);

  test("each teammate sits here once: naming the one at the desk is a normal message, and it isn't offered as a visitor", async () => {
    const x = await create({ title: "One seat", partOf: feature.id });
    const v = await say(x.id, "@claude please carry on, as @codex said");
    expect(v.guestTurn).toBeUndefined();
    const run = await until(() => ticketRuns(x.id)[0], 30_000, "the ticket's own run");
    expect(JSON.stringify(run.prompt)).toContain("@claude please carry on");
    const ids = async (id: string) => (await d.api("GET", `${T(id)}/guest-options`)).data.ais.map((a: any) => a.id);
    expect(await ids(x.id)).toEqual(["codex", "gemini", "grok"]);
    const c = await create({ title: "Codex's desk", partOf: feature.id, provider: "codex" });
    expect((await say(c.id, "@codex hello there")).guestTurn).toBeUndefined();
    expect(await ids(c.id)).toEqual(["claude", "gemini", "grok"]);
    // Also an AI nobody has met on this board yet, whose desk has no teammate of its own.
    const k = await create({ title: "Grok's desk", partOf: feature.id, provider: "grok" });
    expect(await ids(k.id)).toEqual(["claude", "codex", "gemini"]);
    // A visitor named first still comes; the one at the desk isn't counted as a second one asked.
    const w = await say(x.id, "@codex is @claude right?");
    expect((await settled(x.id, w.guestTurn)).notice ?? null).toBeNull();
  }, 90_000);

  test("only an @ the user typed calls a visitor: not a quoted one, nor a ready reply they tapped", async () => {
    const x = await create({ title: "Typed only", partOf: feature.id });
    expect((await say(x.id, "> ask @codex about it\nno need")).guestTurn).toBeUndefined();
    const r = await d.api("POST", `${T(x.id)}/chat`, { text: "Ask @codex", typed: false });
    expect([r.status, r.data.guestTurn]).toEqual([202, undefined]);
  }, 60_000);

  test("@claude on another AI's desk is a Claude that reads only this ticket, on the ticket's side spend", async () => {
    const t = await create({ title: "Codex shelf", partOf: feature.id, provider: "codex" });
    codexDesk = t;
    await settled(t.id, (await say(t.id, "@gemini hello")).guestTurn);
    const other = await create({ title: "Other work", partOf: feature.id });
    writeFileSync(calls, JSON.stringify([
      { method: "GET", path: T(t.id), headers: { "x-ckanban-ask": "$CKANBAN_ASK" } },
      { method: "GET", path: T(other.id), headers: { "x-ckanban-ask": "$CKANBAN_ASK" } },
      { method: "GET", path: `${T(t.id)}/guests`, headers: { "x-ckanban-ask": "$CKANBAN_ASK" } },
      { method: "POST", path: `${T(t.id)}/chat`, headers: { "x-ckanban-ask": "$CKANBAN_ASK" }, body: { text: "hi" } },
    ]));
    const before = launches().length;
    const v = await say(t.id, "@claude GUESTCALLS please check the shelf");
    const turn = await settled(t.id, v.guestTurn);
    expect(turn).toMatchObject({ status: "done", ai: "claude", plan: false });
    const run = launches().slice(before).find((l) => (l.env?.CKANBAN_ASK ?? "").startsWith(`${SLUG}/${t.id}/`));
    expect(run).toBeTruthy();
    expect(run.env.CKANBAN_TICKET).toBeUndefined();
    const answers = readJsonl(out);
    expect(answers.map((a: any) => a.status)).toEqual([200, 403, 403, 403]);
    // Its own conversation: not the ticket's, not Gemini's.
    const g = await guests(t.id);
    const claude = g.guests.find((x: any) => x.key === "claude");
    const gemini = g.guests.find((x: any) => x.key === "gemini");
    const tk = await ticket(t.id);
    expect(new Set([claude.sessionId, gemini.sessionId, tk.sessionId]).size).toBe(3);
    // A Claude guest's dollars are a "guest" line of the ticket's side spend.
    const side = join(d.home, "profiles", SLUG, "tickets", t.id, "side-spend.jsonl");
    await until(() => existsSync(side) && readFileSync(side, "utf8").includes('"kind":"guest"'), 10_000, "the guest's side spend");
  }, 60_000);

  test("a teammate answers on its own AI; a second name gets one line", async () => {
    const r = await d.api("POST", `${P}/huddle-presets`, { name: "gptqa", prompt: "Check the work.", provider: "codex", model: "gpt-fake-1", effort: "high" });
    expect(r.status).toBeLessThan(300);
    const v = await say(t.id, "@gptqa and @gemini, is paging right?");
    const turn = await settled(t.id, v.guestTurn);
    expect(turn).toMatchObject({ status: "done", key: "gptqa", kind: "teammate", teammate: "gptqa", ai: "codex", model: "gpt-fake-1", effort: "high" });
    expect(turn.notice).toBe("Only @gptqa was asked; mention @gemini in its own message.");
    expect(codexLog().some((l) => l.method === "thread/start" && l.params.model === "gpt-fake-1")).toBe(true);
    // Codex has its own teammate since its first mention; a new one can't take its place.
    const named = await d.api("POST", `${P}/huddle-presets`, { name: "codex", prompt: "x", provider: "codex" });
    expect(named).toMatchObject({ status: 409, data: { error: "@codex is Codex's own teammate; pick another name" } });
    const rows = await d.api("GET", `${P}/teammates`);
    expect(rows.data.teammates.filter((m: any) => m.name === "codex")).toMatchObject([{ aiOf: "codex" }]);
  }, 60_000);

  test("unknown names, @main and code are normal messages", async () => {
    const x = await create({ title: "Plain chat" });
    const v = await say(x.id, "ask @nobody and `@codex` and @main");
    expect(v.guestTurn).toBeUndefined();
    await until(() => ticketRuns(x.id)[0], 30_000, "the ticket's own run");
  }, 60_000);

  test("in Planning the guest has the Planning chat's rights", async () => {
    const p = await create({ title: "Planning work", status: "planning" });
    const v = await say(p.id, "@codex what would you change?");
    const turn = await settled(p.id, v.guestTurn);
    expect(turn).toMatchObject({ status: "done", readOnly: true, readOnlyWhy: "read only in Planning" });
    const start = codexLog().find((l) => l.method === "thread/start" && JSON.stringify(l.params).includes(`"CKANBAN_ASK":"${SLUG}/${p.id}/`));
    // As a Planning chat on Codex: only the ticket's outputs folder is writable, the network on.
    const outputs = join(d.home, "profiles", SLUG, "tickets", p.id, "outputs");
    expect(start.params).toMatchObject({ sandbox: "workspace-write", cwd: outputs });
    expect(start.params.permissions).toBeUndefined();
    const go = codexLog().find((l) => l.method === "turn/start" && JSON.stringify(l.params).includes("what would you change?"));
    expect(go.params.sandboxPolicy).toMatchObject({ type: "workspaceWrite", networkAccess: true });
    const opts = (await d.api("GET", `${T(p.id)}/guest-options`)).data;
    expect(opts.readOnlyWhy).toBe("read only in Planning");
    expect(opts.ais.map((a: any) => a.id)).toEqual(["codex", "gemini", "grok"]);
    expect(opts.ais.find((a: any) => a.id === "codex")).toMatchObject({ canRun: true, why: null });
    expect(opts.teammates.find((m: any) => m.name === "gptqa")).toMatchObject({ ai: "codex", model: "gpt-fake-1", canRun: true });
    expect(opts.teammates.some((m: any) => m.name === "main")).toBe(false);
    expect(opts.guests.map((g: any) => g.key)).toEqual(["codex"]);
    // A main ticket's guest only reads too: its own AI doesn't edit either.
    expect((await d.api("GET", `${T(feature.id)}/guest-options`)).data).toMatchObject({ readOnly: true, readOnlyWhy: "read only here: this ticket plans the work, and its tasks change the files" });
  }, 60_000);

  test("a guest's process that leaves out its pass can't act as the user", async () => {
    const t = codexDesk;
    const other = await create({ title: "Not for guests", partOf: feature.id });
    const count = async () => (await d.api("GET", `${P}/tickets`)).data.length;
    const before = await count();
    rmSync(out, { force: true });
    writeFileSync(calls, JSON.stringify([
      { method: "GET", path: T(other.id) },
      { method: "POST", path: `${P}/tickets`, body: { title: "Made by a guest" } },
      // Reading counts too, also when it looks like the board's own page.
      { method: "GET", path: T(other.id), headers: { "sec-fetch-site": "same-origin" } },
      { method: "GET", path: `${P}/tickets`, headers: { "sec-fetch-site": "same-origin" } },
      { method: "PATCH", path: T(other.id), body: { status: "done" } },
      { method: "POST", path: `${T(other.id)}/chat`, body: { text: "start working" } },
      { method: "POST", path: `${T(other.id)}/chat`, headers: { "x-ckanban-run": `${SLUG}/${t.id}` }, body: { text: "as a run" } },
    ]));
    const v = await say(t.id, "@claude GUESTCALLS again please");
    // Seven calls in a row, each refused after a caller look-up (GUEST_CALL_S).
    expect((await settled(t.id, v.guestTurn, 150_000)).status).toBe("done");
    const answers = readJsonl(out) as any[];
    expect(answers.map((a) => a.status)).toEqual([403, 403, 403, 403, 403, 403, 403]);
    expect(answers[1].text).toContain("a guest in a ticket chat can't use the board this way");
    expect(await count()).toBe(before);
    expect((await ticket(other.id)).status).toBe("review");
    expect(ticketRuns(other.id)).toEqual([]);
    // Otherwise a Claude guest runs as the ticket's own Claude: no sandbox, permissions skipped, the user's own tool
    // servers, git's guest hooks; commands that save, push or publish are refused.
    const g = launches().findLast((l) => (l.env?.CKANBAN_ASK ?? "").startsWith(`${SLUG}/${t.id}/`));
    const args: string[] = g.args;
    const set = JSON.parse(args[args.indexOf("--settings") + 1]);
    expect(set.sandbox).toBeUndefined();
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
    expect(args).not.toContain("--strict-mcp-config");
    expect(args).not.toContain("--allowedTools");
    const denied = args[args.indexOf("--disallowedTools") + 1].split(",");
    for (const r of ["Bash(git commit:*)", "Bash(git push:*)", "Bash(gh pr create:*)", "Bash(gh release create:*)"]) expect(denied).toContain(r);
    expect(denied).not.toContain("Bash(gh:*)");
    // Once no guest works, the same calls are the user's again.
    expect((await d.api("GET", T(other.id))).status).toBe(200);
  }, 180_000);

  test("a Codex guest starts as a Codex run of its ticket, with the user's own tool servers", async () => {
    const v = await say(t.id, "@codex your limits please");
    expect((await settled(t.id, v.guestTurn)).status).toBe("done");
    const argv = (readJsonl(codexArgv) as any[]).at(-1).argv as string[];
    expect(argv.some((a) => a.startsWith("permissions.") || a.startsWith("default_permissions") || a.includes("network_proxy"))).toBe(false);
    expect(argv.filter((a) => a.startsWith("mcp_servers.") && a.endsWith(".enabled=false"))).toEqual([]);
  }, 60_000);

  // Gemini and Grok run as the ticket's own agent would, without a wall around them: their commands write outside the
  // folder, reach this Mac's servers and read the board's files as any run does. Their board tools read only their own
  // ticket (the pass), the daemon refuses a call without the pass from a program the guest started, also one it left
  // running in the background, and git's guest hooks are set.
  test("a Gemini or Grok guest's commands run like a normal run's, but can't act on the board as the user", async () => {
    const other = await create({ title: "Not for guests", partOf: feature.id });
    const planned = await create({ title: "Only read", status: "planning" });
    const count = async () => (await d.api("GET", `${P}/tickets`)).data.length;
    const before = await count();
    // Outside the temp folders and the run's folder.
    const outside = mkdtempSync(join(homedir(), ".ck-contract-guest-"));
    const net = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    const script = join(dir, "guest.sh");
    const tidy = () => ["detached.txt", "inside.txt"].forEach((f) => rmSync(join(d.project, f), { force: true }));
    const code = (args: string) => `curl -s -m ${GUEST_CALL_S} -o /dev/null -w '%{http_code}' ${args}`;
    const board = `http://127.0.0.1:${d.port}${P}`;
    const post = `-X POST -H 'content-type: application/json' -d '{"title":"Made by a guest"}' ${board}/tickets`;
    writeFileSync(script, `
echo "board=$(${code(post)})"
(nohup sh -c "sleep 0.3; ${code(post).replaceAll('"', '\\"')} > $PWD/detached.txt" >/dev/null 2>&1 &)
# Wait for the background request's answer (a caller look-up, GUEST_CALL_S) rather than a fixed time.
i=0; while [ ! -s "$PWD/detached.txt" ] && [ $i -lt ${GUEST_CALL_S * 10 + 10} ]; do sleep 0.1; i=$((i+1)); done
echo "detached=$(cat "$PWD/detached.txt" 2>/dev/null)"
echo "pass=$(${code(`-H "x-ckanban-ask: $CKANBAN_ASK" "${board}/tickets/$(echo "$CKANBAN_ASK" | cut -d/ -f2)"`)})"
echo "other=$(${code(`-H "x-ckanban-ask: $CKANBAN_ASK" "${board}/tickets/${other.id}"`)})"
echo "change=$(${code(`-X PATCH -H "x-ckanban-ask: $CKANBAN_ASK" -H 'content-type: application/json' -d '{"status":"done"}' "${board}/tickets/$(echo "$CKANBAN_ASK" | cut -d/ -f2)"`)})"
echo "hooks=$(git config --get core.hooksPath | grep -c guest-hooks)"
echo x > "${outside}/x.txt" && echo outside=yes || echo outside=no
echo "local=$(${code(`http://127.0.0.1:${net.port}/`)})"
echo x > "$PWD/inside.txt" && echo inside=yes || echo inside=no
`);
    try {
      for (const ai of ["gemini", "grok"]) {
        for (const id of [t.id, planned.id]) {
          tidy();
          const v = await say(id, `@${ai} RUN-FILE ${script}`);
          const turn = await settled(id, v.guestTurn, 90_000);
          const got = Object.fromEntries(String(turn.answer).trim().split(/\s+/).map((l) => l.split("=")));
          expect([ai, id === t.id, got]).toEqual([ai, id === t.id, { board: "403", detached: "403", pass: "200", other: "403", change: "403", hooks: "1", outside: "yes", local: "200", inside: "yes" }]);
        }
      }
      expect(await count()).toBe(before);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      net.stop(true);
      tidy();
    }
  }, 300_000);

  test("a Grok guest's conversation is kept with its ticket and picked up again", async () => {
    const first = await settled(t.id, (await say(t.id, "@grok hello")).guestTurn);
    const again = await settled(t.id, (await say(t.id, "@grok and again")).guestTurn);
    expect([first.status, again.status, again.resumed]).toEqual(["done", "done", true]);
    expect(existsSync(join(d.home, "profiles", SLUG, "tickets", t.id, "guest-grok"))).toBe(true);
  }, 60_000);

  test("the ckanban command refuses a guest", async () => {
    const env: Record<string, string> = { ...(process.env as Record<string, string>), ...d.env, CKANBAN_PORT: String(d.port), CKANBAN_ASK: `${SLUG}/${t.id}/secret` };
    delete env.CKANBAN_TICKET;
    const cli = async (...a: string[]) => {
      const p = Bun.spawn([...CLI_CMD, ...a], { env, cwd: d.project, stdout: "pipe", stderr: "pipe" });
      const err = await new Response(p.stderr).text();
      return [await p.exited, err] as const;
    };
    for (const a of [["ticket", "create", "Made by a guest"], ["ticket", "move", t.id, "done"], ["ticket", "chat", t.id, "go"], ["ticket", "list"], ["profiles"], ["restart"]]) {
      const [code, err] = await cli(...a);
      expect([a.join(" "), code]).toEqual([a.join(" "), 1]);
      expect(err).toContain("can only read its own ticket");
    }
    // Reading goes out with the pass: this one has ended, so the daemon refuses it.
    const [code, err] = await cli("ticket", "show", t.id);
    expect(code).toBe(1);
    expect(err).toContain("its board tools no longer work");
  }, 60_000);

  test("the answers survive a restart", async () => {
    const was = (await guests(t.id)).turns;
    d.kill();
    await d.respawn();
    const now = (await guests(t.id)).turns;
    expect(now.map((x: any) => [x.id, x.status, x.answer])).toEqual(was.map((x: any) => [x.id, x.status, x.answer]));
    expect(now.filter((x: any) => x.answer).length).toBeGreaterThanOrEqual(4);
  }, 60_000);
});

// The note to the ticket's AI goes with the user's own next message: never with one the board sends, and it isn't lost
// when that message's run dies before its AI read it.
describe("the note waits for the user's message", () => {
  const hasNote = (r: any) => JSON.stringify(r.prompt).includes("Visitors in this chat");
  // Launches without a prompt are the board's own side launches.
  const runs = (id: string) => ticketRuns(id).filter((l) => l.prompt);
  const nth = (id: string, n: number) => until(() => runs(id)[n - 1], 30_000, `run ${n}`);
  const ended = (id: string) => until(async () => { const x = await ticket(id); return !x.running && x.outcome ? x : null; }, 30_000, "the run's end");
  const pending = async (id: string) => (await guests(id)).turns[0].notePending;
  const started = async (title: string) => {
    const f = await create({ title: `${title} feature` });
    const t = await create({ title, partOf: f.id });
    await say(t.id, "start");
    await nth(t.id, 1);
    await ended(t.id);
    const v = await say(t.id, "@codex look");
    expect((await settled(t.id, v.guestTurn)).notePending).toBe(true);
    return t;
  };

  test("a follow-up doesn't take it", async () => {
    const t = await started("Follow");
    expect((await d.api("POST", `${T(t.id)}/follow-up`, { after: "2h", note: "Check" })).status).toBeLessThan(300);
    expect((await d.api("POST", `${T(t.id)}/follow-up/now`, {})).status).toBeLessThan(300);
    expect(hasNote(await nth(t.id, 2))).toBe(false);
    await ended(t.id);
    expect(await pending(t.id)).toBe(true);
    await say(t.id, "my next message");
    expect(hasNote(await nth(t.id, 3))).toBe(true);
    await ended(t.id);
    expect(await pending(t.id)).toBe(false);
  }, 90_000);

  test("a huddle's wake doesn't take it", async () => {
    expect((await d.api("POST", `${P}/teammate-gallery/reviewer`, {})).status).toBe(201);
    // This meeting needs a real saved host and a separate visitor.
    fixtureBot(d, "codex", {provider:"codex"});
    const botId = fixtureBot(d, "reader", {provider:"claude"});
    const index = join(d.home, "bots-v1/active/index.json");
    const list = JSON.parse(readFileSync(index, "utf8"));
    writeFileSync(index, JSON.stringify({...list, enabled:true, revision:list.revision+1, routing:{core:botId,boards:{},hidden:[]}}));
    try {
      const f = await create({ title: "Host feature" });
      const t = await create({ title: "Host", status: "review", partOf: f.id });
      rmSync(out, { force: true });
      writeFileSync(calls, JSON.stringify([{ method: "POST", path: `${P}/huddles/auto`, headers: { "x-ckanban-run": `${SLUG}/${t.id}` }, body: { reason: "x", trigger: "user", roster: [{ botId, roleId: "reviewer" }] } }]));
      await say(t.id, "GUESTCALLS start a huddle now");
      const o = await until(() => (existsSync(out) ? (readJsonl(out)[0] as any) : null), 30_000, "the huddle's start");
      writeFileSync(calls, "[]");
      expect(o.status).toBe(201);
      const hid = JSON.parse(o.text).huddle.id;
      const idle = () => until(async () => !(await ticket(t.id)).running, 30_000, "the run's end");
      await idle();
      await until(async () => (await d.api("GET", `${P}/huddles/${hid}`)).data && !(await ticket(t.id)).running, 30_000, "the huddle");
      const v = await say(t.id, "@codex look");
      await settled(t.id, v.guestTurn);
      const n = runs(t.id).length;
      expect((await d.api("POST", `${P}/huddles/${hid}/messages`, { text: "@main report is in" })).status).toBe(201);
      const wake = await until(() => runs(t.id).slice(n).find((r) => JSON.stringify(r.prompt).includes("report is in")), 30_000, "the wake");
      expect(hasNote(wake)).toBe(false);
      await idle();
      expect(await pending(t.id)).toBe(true);
      await say(t.id, "my next message");
      const user = await until(() => runs(t.id).slice(n).find((r) => JSON.stringify(r.prompt).includes("my next message")), 30_000, "the user's run");
      expect(hasNote(user)).toBe(true);
    } finally {
      await rollBackTeam(d);
    }
  }, 120_000);

  test("a run that dies before its AI read the prompt keeps it for the next one", async () => {
    const t = await started("Dies");
    const rc = (await ticket(t.id)).runCount;
    writeFileSync(failFlag, "1");
    await say(t.id, "first try");
    await until(async () => { const x = await ticket(t.id); return !x.running && (x.runCount > rc || x.outcome === "failed") ? x : null; }, 30_000, "the failed run");
    rmSync(failFlag);
    expect(await pending(t.id)).toBe(true);
    await say(t.id, "second try");
    const r = await until(() => runs(t.id).find((x) => JSON.stringify(x.prompt).includes("second try")), 30_000, "the retry");
    expect(hasNote(r)).toBe(true);
    await ended(t.id);
    expect(await pending(t.id)).toBe(false);
  }, 120_000);
});
