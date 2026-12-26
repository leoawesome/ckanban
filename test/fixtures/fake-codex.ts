#!/usr/bin/env bun
// Fake `codex app-server` for tests (Rust `rust/board/crates/ais/tests/all/codex_fake.rs` and the contract daemon's `codex` stub):
// JSON-RPC over stdio, one JSON object per line, no "jsonrpc" field, as codex-cli 0.174 speaks it (see the Codex
// provider's README). Never reaches OpenAI.
// FAKE_CODEX_LOG=<file>: appends one JSON line per request the board sends ({method, params}), per answer the board
// gives to the fake's own requests ({answer, result}) and per detached child it starts ({sleepPid}, {jobPid}).
// FAKE_CODEX_ARGV=<file>: appends one JSON line per start with the arguments it was started with ({argv}).
// FAKE_CODEX_STATE=<file> (JSON, read at start): {signedOut: true} → account/read says signed out (and
// account/rateLimits/read fails as Codex's does); {apiKey: true} → signed in with an API key; {usedPercent: N} → the
// 5 hour window account/rateLimits/read reports (default 42; at 100 it says the limit is reached); {configModel,
// configEffort} → the model and effort config/read says Codex's config.toml sets (default none); {forkNoFile: true} →
// thread/fork writes no rollout for the copy (as when Codex writes it only later); {heldUntil: <epoch ms>} →
// thread/resume answers "thread … already has an active writer" until then (a terminal's Codex still holds it), with
// a coloured log line on stderr as Codex writes; {signsOut: true} → the sign-in goes in the middle of a turn: it uses a
// tool, then fails with Codex's 401; {lost: [threadId]} → thread/resume finds no rollout for those (as for
// ids starting 00000000).
// What a turn does depends on words in its message: CALL-TOOL (a ckanban update_status call), SHELL (a command),
// ASK (asks to change a file and to run a board tool, and reports the answers), SLEEP (starts a detached `sleep 300`
// and waits to be interrupted), JOB (a shell in a session of its own starts a background `bun` job and exits, as
// `server &` does, and a shared `sccache` ({sharedPid}), then waits to be interrupted), RESULT-DONE (the answer ends with a done result line), LONG-REPLY (an answer long enough for Say it simpler), SLOW (waits 1.5 s before answering, for steering), SLOW-START (answers turn/start after 3 s), FAIL-MODEL / LIMIT (the turn fails
// with modelNotFound / usageLimitExceeded; LIMIT first reports the 5 hour window full, resetting in 2 hours from now,
// LIMIT-QUIET sends no plan report at all). The final answer is "Done: <message>" plus "+ <steer>" per steer.
// The board's locked job call (thread/start with isolatedDynamicTools) answers "In plain words: it is done.", or {}
// when it asks for JSON.
// Thread ids are UUIDv7, as Codex's, and each thread keeps a small rollout file (its messages, each with its turn's
// id) under <CODEX_HOME or HOME/.codex>/sessions/YYYY/MM/DD, so the board can find and read its chat. thread/fork
// writes the copy's rollout as Codex does: a first line whose `history_base` names the thread and how many bytes of
// its rollout come first (up to the turn `beforeTurnId`, which must be one of that thread's own: a turn from before an
// earlier copy isn't, so the copy can't go back to it).
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const log = (x: unknown) => process.env.FAKE_CODEX_LOG && appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(x) + "\n");
// `codex mcp list --json`: the user's own tool servers (FAKE_CODEX_MCP, names with commas between).
if (process.argv[2] === "mcp") {
  console.log(JSON.stringify((process.env.FAKE_CODEX_MCP ?? "").split(",").filter(Boolean).map((name) => ({ name, enabled: true }))));
  process.exit(0);
}
if (process.env.FAKE_CODEX_ARGV) appendFileSync(process.env.FAKE_CODEX_ARGV, JSON.stringify({ argv: process.argv.slice(2) }) + "\n");
const state = process.env.FAKE_CODEX_STATE && existsSync(process.env.FAKE_CODEX_STATE) ? JSON.parse(readFileSync(process.env.FAKE_CODEX_STATE, "utf8")) : {};
const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
const note = (method: string, params: unknown) => send({ method, params });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uuid = () => crypto.randomUUID();
/// A UUIDv7 (time first), the kind of id Codex gives its threads.
const uuid7 = () => {
  const hex = Date.now().toString(16).padStart(12, "0") + uuid().replace(/-/g, "").slice(12);
  const h = hex.slice(0, 12) + "7" + hex.slice(13, 16) + ((parseInt(hex[16], 16) & 3) | 8).toString(16) + hex.slice(17, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const rollouts = new Map<string, string>();
const codexHome = () => process.env.CODEX_HOME || (process.env.HOME ? join(process.env.HOME, ".codex") : "");
/// A thread's rollout file written earlier (by another app-server: a run, a copy), if any.
const findRollout = (id: string): string | undefined => {
  const sessions = join(codexHome(), "sessions");
  if (!codexHome() || !existsSync(sessions)) return undefined;
  const name = (readdirSync(sessions, { recursive: true }) as string[]).find((n) => n.endsWith(`-${id}.jsonl`));
  return name ? join(sessions, name) : undefined;
};
/// Appends events to the thread's rollout file (made at thread/start in its day's folder).
const record = (id: string, ...events: unknown[]) => {
  const home = codexHome();
  if (!home) return;
  let file = rollouts.get(id) ?? findRollout(id);
  if (!file) {
    const now = new Date();
    const dir = join(home, "sessions", String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, "0"), String(now.getUTCDate()).padStart(2, "0"));
    mkdirSync(dir, { recursive: true });
    file = join(dir, `rollout-${now.toISOString().slice(0, 19).replace(/:/g, "-")}-${id}.jsonl`);
    rollouts.set(id, file);
  }
  for (const e of events) appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), ...(e as object) }) + "\n");
};
const said = (type: string, text: string, turnId: string) => ({ type: "event_msg", payload: { type: "item_completed", turn_id: turnId, item: { type, id: uuid(), content: [{ type: "text", text }] } } });
/// The plan windows as Codex reports them; the 5 hour one `used` % full, resetting at `reset` (epoch seconds).
const windows = (used: number, reset: number) => ({
  limitId: "codex",
  primary: { usedPercent: used, windowDurationMins: 300, resetsAt: reset },
  secondary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: reset + 6 * 86400 },
  planType: "plus",
  rateLimitReachedType: used >= 100 ? "rate_limit_reached" : null,
});
const inTwoHours = () => Math.floor(Date.now() / 1000) + 7200;

let threadId = "";
let model = "gpt-fake-1";
let turn: { id: string; steers: string[]; interrupted: boolean; wake?: () => void } | null = null;
let myId = 1000;
const waiting = new Map<number, (r: unknown) => void>();
const ask = (method: string, params: unknown) =>
  new Promise((resolve) => {
    const id = ++myId;
    waiting.set(id, resolve);
    send({ method, id, params });
  });

function item(type: string, extra: Record<string, unknown>) {
  return { type, id: `exec-${uuid()}`, ...extra };
}

async function runTurn(text: string) {
  const t = turn!;
  note("turn/started", { threadId, turn: { id: t.id, status: "inProgress" } });
  note("item/completed", { threadId, turnId: t.id, item: { type: "userMessage", id: uuid(), content: [{ type: "text", text }] } });
  if (!text.includes("LIMIT-QUIET")) note("account/rateLimits/updated", { rateLimits: windows(3, inTwoHours()) });
  const msg = item("agentMessage", { text: "Working on it", phase: "commentary" });
  note("item/started", { item: { ...msg, text: "" } });
  note("item/agentMessage/delta", { itemId: msg.id, delta: "Working " });
  note("item/agentMessage/delta", { itemId: msg.id, delta: "on it" });
  note("item/completed", { item: msg });
  if (text.includes("CALL-TOOL") || state.signsOut) {
    const call = item("mcpToolCall", { server: "ckanban", tool: "update_status", arguments: { sections: { Done: "fake" } }, status: "inProgress" });
    note("item/started", { item: call });
    note("item/completed", { item: { ...call, status: "completed", result: { content: [{ type: "text", text: "Status updated" }] } } });
  }
  if (state.signsOut) {
    const error = { message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header", codexErrorInfo: "unauthorized" };
    note("error", { error, willRetry: false, threadId, turnId: t.id });
    note("turn/completed", { threadId, turn: { id: t.id, status: "failed", error, items: [] } });
    turn = null;
    return;
  }
  if (text.includes("FAIL-MODEL") || text.includes("LIMIT")) {
    const limit = text.includes("LIMIT");
    if (limit && !text.includes("LIMIT-QUIET")) note("account/rateLimits/updated", { rateLimits: windows(100, inTwoHours()) });
    const error = limit
      ? { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" }
      : { message: `The '${model}' model is not supported when using Codex with a ChatGPT account.`, codexErrorInfo: "modelNotFound" };
    note("error", { error, willRetry: false, threadId, turnId: t.id });
    note("turn/completed", { threadId, turn: { id: t.id, status: "failed", error, items: [] } });
    turn = null;
    return;
  }
  if (text.includes("SHELL")) {
    const cmd = item("commandExecution", { command: "/bin/zsh -lc 'echo hi'", cwd: process.cwd(), status: "inProgress" });
    note("item/started", { item: cmd });
    note("item/completed", { item: { ...cmd, status: "completed", exitCode: 0, aggregatedOutput: "hi\n" } });
  }
  if (text.includes("ASK")) {
    const file = await ask("item/fileChange/requestApproval", { threadId, turnId: t.id, itemId: "exec-f", reason: null });
    log({ answer: "item/fileChange/requestApproval", result: file });
    const tool = await ask("mcpServer/elicitation/request", { threadId, turnId: t.id, serverName: "ckanban", mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "update_status" }, message: "Allow?", requestedSchema: { type: "object", properties: {} } });
    log({ answer: "mcpServer/elicitation/request", result: tool });
    const other = await ask("attestation/generate", {});
    log({ answer: "attestation/generate", result: other });
  }
  if (text.includes("SLEEP")) {
    const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
    child.unref();
    log({ sleepPid: child.pid });
    note("item/started", { item: item("commandExecution", { command: "/bin/zsh -lc 'sleep 300'", status: "inProgress" }) });
    await new Promise<void>((r) => (t.wake = r));
  }
  if (text.includes("JOB")) {
    const sh = spawn("/bin/sh", ["-c", `"${process.execPath}" -e "setTimeout(() => {}, 300000)" >/dev/null 2>&1 & echo $!`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    sh.stdout.on("data", (d) => (out += d));
    await new Promise((r) => sh.on("close", r));
    log({ jobPid: Number(out.trim()) });
    // A shared program the run happened to start (as cargo starts the `sccache` server): it must outlive Stop.
    const dir = mkdtempSync(join(tmpdir(), "fake-codex-"));
    symlinkSync(process.execPath, join(dir, "sccache"));
    const sh2 = spawn("/bin/sh", ["-c", `"${join(dir, "sccache")}" -e "setTimeout(() => {}, 300000)" >/dev/null 2>&1 & echo $!`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    let out2 = "";
    sh2.stdout.on("data", (d) => (out2 += d));
    await new Promise((r) => sh2.on("close", r));
    log({ sharedPid: Number(out2.trim()) });
    note("item/started", { item: item("commandExecution", { command: "/bin/zsh -lc 'server &'", status: "inProgress" }) });
    await new Promise<void>((r) => (t.wake = r));
  }
  if (text.includes("SLOW")) await sleep(1500);
  if (t.interrupted) return;
  let words = `Done: ${text.slice(0, 60)}${t.steers.map((s) => ` + ${s}`).join("")}`;
  if (text.includes("LONG-REPLY")) words += `\n${"a lot of words ".repeat(20)}`;
  if (text.includes("RESULT-DONE")) words += '\nCKANBAN_RESULT: {"status":"done","prUrl":null,"summary":"fake codex done"}';
  const fin = item("agentMessage", { text: words, phase: "final_answer" });
  note("item/started", { item: { ...fin, text: "" } });
  note("item/completed", { item: fin });
  note("thread/tokenUsage/updated", { threadId, turnId: t.id, tokenUsage: { total: { totalTokens: 20000 }, last: { totalTokens: 12345 }, modelContextWindow: 258400 } });
  record(threadId, said("UserMessage", text, t.id), said("AgentMessage", words, t.id));
  note("turn/completed", { threadId, turn: { id: t.id, status: "completed", items: [fin], durationMs: 5 } });
  turn = null;
}

/// The board's locked job call this process serves, if it does (its thread/start).
let locked: any = null;
function threadReply(id: string, params: any) {
  threadId = id;
  if (params?.model) model = params.model;
  return { thread: { id, cwd: params?.cwd ?? process.cwd(), path: `/tmp/rollout-${id}.jsonl`, status: { type: "idle" }, turns: [] }, model, reasoningEffort: "medium", approvalPolicy: params?.approvalPolicy, sandbox: { type: params?.sandbox }, activePermissionProfile: params?.permissions ? { id: params.permissions, extends: null } : null };
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === undefined && m.id !== undefined) {
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    w?.(m.result ?? { error: m.error });
    return;
  }
  log({ method: m.method, params: m.params });
  const reply = (result: unknown) => send({ id: m.id, result });
  const fail = (message: string) => send({ id: m.id, error: { code: -32600, message } });
  switch (m.method) {
    case "initialize":
      return reply({ userAgent: "fake-codex/0.0.0", codexHome: "/tmp/fake-codex", platformFamily: "unix", platformOs: "macos" });
    case "initialized":
      return;
    case "account/read":
      if (state.signedOut) return reply({ account: null, requiresOpenaiAuth: true });
      if (state.apiKey) return reply({ account: { type: "apiKey" }, requiresOpenaiAuth: true });
      return reply({ account: { type: "chatgpt", planType: "plus", email: "someone@example.com" }, requiresOpenaiAuth: true });
    case "account/rateLimits/read":
      if (state.signedOut) return fail("codex account authentication required to read rate limits");
      return reply({ ordinaryUsageAllowed: true, rateLimits: windows(state.usedPercent ?? 42, inTwoHours()), rateLimitsByLimitId: {} });
    case "config/read":
      return reply({ config: { model: state.configModel ?? null, model_reasoning_effort: state.configEffort ?? null }, origins: {} });
    case "model/list":
      return reply({
        data: [
          { id: "gpt-fake-1", model: "gpt-fake-1", displayName: "GPT Fake 1", hidden: false, isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: ["low", "medium", "high", "ultra"].map((e) => ({ reasoningEffort: e })) },
          { id: "gpt-fake-mini", model: "gpt-fake-mini", displayName: "GPT Fake Mini", hidden: false, isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
          { id: "gpt-hidden", hidden: true },
        ],
        nextCursor: null,
      });
    case "thread/start":
      if (m.params?.isolatedDynamicTools) {
        // The board's locked job call (`routines::codex_job`): a temporary thread without tools of its own.
        locked = m.params;
        threadId = uuid7();
        return reply({ isolatedDynamicTools: true, thread: { id: threadId, ephemeral: true, model: m.params.model, environments: [] } });
      }
      reply(threadReply(uuid7(), m.params));
      record(threadId, { type: "session_meta", payload: { id: threadId, cwd: m.params?.cwd ?? process.cwd(), originator: "ckanban" } });
      return note("thread/started", { thread: { id: threadId } });
    case "thread/resume":
      if (!/^[0-9a-f-]{36}$/.test(m.params.threadId) || m.params.threadId.startsWith("00000000") || (state.lost ?? []).includes(m.params.threadId)) return fail(`no rollout found for thread id ${m.params.threadId}`);
      if (state.heldUntil && Date.now() < state.heldUntil) {
        process.stderr.write(`\x1b[2m${new Date().toISOString()}\x1b[0m \x1b[31mERROR\x1b[0m Failed to create session: thread-store conflict: thread ${m.params.threadId} already has an active writer\n`);
        return fail(`thread ${m.params.threadId} already has an active writer`);
      }
      return reply(threadReply(m.params.threadId, m.params));
    case "turn/start": {
      if (locked) {
        reply({});
        const text = String(locked.developerInstructions).startsWith("Return only one JSON value") ? "{}" : "In plain words: it is done.";
        note("item/completed", { threadId, item: { type: "agentMessage", id: uuid(), text } });
        return note("turn/completed", { threadId, turn: { id: uuid(), status: "completed" } });
      }
      if (turn) return fail("a turn is already running");
      const text = (m.params.input ?? []).map((i: any) => i.text).join("");
      turn = { id: uuid(), steers: [], interrupted: false };
      const answer = () => {
        reply({ turn: { id: turn!.id, status: "inProgress", items: [] } });
        void runTurn(text);
      };
      // SLOW-START: the turn's id comes only after 3 s (a Stop before it).
      if (text.includes("SLOW-START")) setTimeout(answer, 3000);
      else answer();
      return;
    }
    case "turn/steer": {
      if (!turn || m.params.expectedTurnId !== turn.id) return fail("no active turn to steer");
      const text = (m.params.input ?? []).map((i: any) => i.text).join("");
      turn.steers.push(text);
      reply({ turnId: turn.id });
      return note("item/completed", { item: { type: "userMessage", id: uuid(), content: [{ type: "text", text }] } });
    }
    case "turn/interrupt": {
      reply({});
      if (!turn) return;
      const t = turn;
      t.interrupted = true;
      turn = null;
      t.wake?.();
      return note("turn/completed", { threadId, turn: { id: t.id, status: "interrupted", items: [] } });
    }
    case "thread/compact/start":
      return reply({});
    case "thread/fork": {
      // A copy of the thread (Branch, Fork from here, Rewind); a turn id starting "missing" is one it doesn't have.
      const before = m.params.beforeTurnId ? String(m.params.beforeTurnId) : null;
      if (before?.startsWith("missing")) return fail(`turn ${before} not found`);
      const src = findRollout(m.params.threadId);
      let base: { thread_id: string; end_byte_offset: number } | null = null;
      if (src) {
        const raw = readFileSync(src, "utf8");
        let end = Buffer.byteLength(raw);
        if (before) {
          let at = 0;
          end = -1;
          for (const line of raw.split("\n")) {
            if (line.includes(`"turn_id":"${before}"`)) {
              end = at;
              break;
            }
            at += Buffer.byteLength(line) + 1;
          }
          if (end < 0) return fail(`turn ${before} not found`);
        }
        base = { thread_id: m.params.threadId, end_byte_offset: end };
      }
      const id = uuid7();
      reply(threadReply(id, m.params));
      if (!state.forkNoFile) record(id, { type: "session_meta", payload: { id, cwd: m.params.cwd ?? process.cwd(), originator: "ckanban", forked_from_id: m.params.threadId, ...(base ? { history_base: base } : {}) } });
      return;
    }
    default:
      return fail(`unknown method ${m.method}`);
  }
});
rl.on("close", () => process.exit(0));
