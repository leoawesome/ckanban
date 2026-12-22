#!/usr/bin/env bun
// Fake `agy acp` (Gemini's Antigravity agent over ACP) for tests (Rust `rust/board/crates/ais/tests/all/acp_fake.rs` and the contract
// daemon's `agy` stub): JSON-RPC 2.0 over stdio, one JSON object per line, as agy 1.5.28 speaks it (see the probe's
// acp-agy.md and `rust/board/crates/ais/src/provider/acp/`). Never reaches Google.
// FAKE_AGY_LOG=<file>: appends one JSON line per request or notification the board sends ({method, params, argv, mcpImports:
// the GROK_*_MCPS_ENABLED switches it was started with}) and
// per answer the board gives to the fake's own requests ({answer, result}).
// FAKE_AGY_STATE=<file> (JSON, read at start): {signedOut: true} → session/new fails "Authentication required" and
// `agy models` asks to sign in. {lost: [sessionId]} → those sessions are lost (as ids starting 00000000 always are).
// `agy models` prints two model ids with their efforts. A prompt's words pick what it does: CALL-TOOL (a ckanban
// update_status call through `call_mcp_tool`), SHELL (a `run_command`; without --dangerously-skip-permissions it asks
// first, and runs only when allowed), EDIT (asks to write /etc/fake-agy.txt when it may not skip asking), SLEEP (a
// `sleep 300` that waits to be cancelled), LIMIT (the prompt fails with agy's quota words, resetting in 2 hours),
// RUN-FILE <path> (runs that shell script and answers with what it printed),
// RESULT-DONE (the answer ends with a done result line), THINK (a thought in two chunks first), TOOLS-WAIT (as Grok: its
// tool servers start first, `_x.ai/mcp/init_progress` 0 then 1 of 2, then `_x.ai/mcp_initialized`). The answer is "Done: <message>".
// Started as Grok (`grok --no-auto-update agent [--always-approve] stdio`, `grok --no-auto-update whoami|models`) it
// speaks Grok's dialect as grok 2.0.15 does: `authenticate` (cached_token) before session/new, tool names in
// `_meta."x.ai/tool"` (read_file, run_terminal_command, write, use_tool "<server>__<tool>"), asks only before an edit
// (allow_always offered first) unless --always-approve, usage in the answer's `_meta.usage`, `_x.ai/*` notifications,
// "Path not found." for a lost session, and the monthly limit words for LIMIT. `usage --json` prints each program's
// plan usage.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const grok = argv[0] === "--no-auto-update";
const mcpImports = { cursor: process.env.GROK_CURSOR_MCPS_ENABLED ?? null, claude: process.env.GROK_CLAUDE_MCPS_ENABLED ?? null };
// As Grok, FAKE_GROK_LOG / FAKE_GROK_STATE when set (the contract daemon keeps the two fakes apart).
const logFile = (grok && process.env.FAKE_GROK_LOG) || process.env.FAKE_AGY_LOG;
const stateFile = (grok && process.env.FAKE_GROK_STATE) || process.env.FAKE_AGY_STATE;
const log = (x: unknown) => logFile && appendFileSync(logFile, JSON.stringify(x) + "\n");
const state = stateFile && existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const lost = (id: unknown) => String(id).startsWith("00000000") || (state.lost ?? []).includes(String(id));
const MODELS = grok ? ["grok-fake", "grok-mini", "claude-fake"] : ["gemini-fake-high", "gemini-fake-low", "gemini-fake-medium", "gemini-fake-xhigh", "gemini-mini-low"];

if (grok && argv[1] === "whoami") {
  console.log(state.signedOut ? "Not logged in. Run `grok login` to sign in." : "✓ Logged in as fake user\nTeam: Fake");
  process.exit(0);
}
if (grok && argv[1] === "models") {
  if (state.signedOut) console.log("Available models:\n  * default");
  else console.log(`You are logged in.\n\nDefault model: grok-fake\n\nAvailable models:\n${MODELS.map((m, i) => `  ${i ? "-" : "*"} ${m}${i ? "" : " (default)"}`).join("\n")}`);
  process.exit(0);
}

// `agy usage --json` / `grok --no-auto-update usage --json`: a plan usage answer in each program's own shape (agy: 25%
// of its weekly bucket left; Grok: 12.5% of its monthly window used), or the sign-in words when signed out.
if ((grok ? argv[1] : argv[0]) === "usage") {
  const reset = new Date(Date.now() + 3 * 86_400_000).toISOString();
  if (state.signedOut) console.log(grok ? "Not logged in. Run `grok login` to sign in." : "Error: Please sign in to view your usage.");
  else if (grok) console.log(JSON.stringify({ status: "ok", plan: "Team", period: "monthly", usedPercent: 12.5, resetsAt: reset, payAsYouGo: { mode: "noPersonalLimit", usedCents: 0 }, partialFailure: null }, null, 2));
  else console.log(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.25, reset_time: reset }] }] } } }));
  process.exit(0);
}

if (argv[0] === "models") {
  console.log("Fetching available models...");
  if (state.signedOut) console.log("Error: Please sign in to view available models. Launch the CLI without arguments to sign in.");
  else for (const m of MODELS) console.log(`${m}\tGemini ${m.split("-").at(-1)}`);
  process.exit(0);
}

const skip = argv.includes(grok ? "--always-approve" : "--dangerously-skip-permissions");
/** With a Grok home of its own (a chat guest's), the session as Grok keeps it, so the board finds it again. */
const keep = (id: string) => {
  if (!grok || !process.env.GROK_HOME) return;
  const dir = join(process.env.GROK_HOME, "agent-host", "sessions", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "session.sqlite"), "");
};
/** The board's own tool server as this session was given it ("board-ckanban" on Grok). */
let boardServer = "ckanban";
let authed = !grok;
let effort = "high";
const send = (m: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...(m as object) }) + "\n");
const update = (sessionId: string, u: Record<string, unknown>) => send({ method: "session/update", params: { sessionId, update: u } });
let model = grok ? "grok-fake" : "gemini-fake-high";
let myId = 0;
const waiting = new Map<string, (r: any) => void>();
const ask = (method: string, params: unknown) =>
  new Promise<any>((resolve) => {
    const id = String(++myId);
    waiting.set(id, resolve);
    send({ id, method, params });
  });
let cancel: (() => void) | null = null;

// Grok lists each model's window (`_meta.totalContextTokens`); agy gives it in `usage_update` instead.
const models = () => ({ availableModels: MODELS.map((m) => ({ modelId: m, name: m, ...(grok ? { _meta: { totalContextTokens: 256000 } } : {}) })), currentModelId: model });

async function prompt(id: unknown, sessionId: string, text: string) {
  let cancelled = false;
  const stop = new Promise<void>((r) => {
    cancel = () => {
      cancelled = true;
      r();
    };
  });
  if (text.includes("LIMIT")) {
    send({ id, error: { code: -32603, message: grok ? "You've hit your monthly limit. Resets in 2h0m0s." : "You've reached your quota limit. Resets in 2h0m0s." } });
    return;
  }
  if (grok) send({ method: "_x.ai/queue/changed", params: { sessionId, entries: [], runningKind: "prompt" } });
  if (grok && text.includes("TOOLS-WAIT")) {
    // Grok waits for its tool servers before the first model call, saying how many are up.
    const pause = () => new Promise((r) => setTimeout(r, 150));
    send({ method: "_x.ai/mcp/init_progress", params: { sessionId, total: 2, connected: 0 } });
    await pause();
    send({ method: "_x.ai/mcp/init_progress", params: { sessionId, total: 2, connected: 1 } });
    send({ method: "_x.ai/mcp/init_progress", params: { sessionId, total: 2, connected: 1 } });
    await pause();
    send({ method: "_x.ai/mcp_initialized", params: { sessionId } });
  }
  if (text.includes("THINK")) for (const t of ["Thinking ", "it over"]) update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: t } });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working on it" }, messageId: "step-1" });
  let step = 2;
  const tool = async (name: string, args: Record<string, unknown>, kind: string, title: string, output: string, locations?: unknown[]) => {
    const toolCallId = grok ? `call-${step++}\nfc_${step}` : `call_${step++}`;
    const base = grok
      ? { toolCallId, kind, title, rawInput: args, _meta: { "x.ai/tool": { name, kind: kind === "edit" ? "write" : kind } } }
      : { toolCallId, name, args, kind, title, rawInput: args, ...(locations ? { locations } : {}) };
    // Grok asks only before an edit.
    if (!skip && (!grok || kind === "edit")) {
      const options = grok
        ? [{ optionId: "allow-edits-session", name: "Yes, allow edits for this session", kind: "allow_always" }, { optionId: "allow", name: "Yes", kind: "allow_once" }, { optionId: "deny", name: "No", kind: "reject_once" }]
        : [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
      const answer = await ask("session/request_permission", { sessionId, toolCall: { sessionUpdate: "tool_call", ...base, status: "pending" }, options });
      log({ answer: "session/request_permission", tool: name, result: answer });
      if (answer?.outcome?.optionId !== "allow") {
        update(sessionId, { sessionUpdate: "tool_call_update", ...base, status: "failed", rawOutput: "Permission denied" });
        return;
      }
    }
    if (grok) {
      // Grok's first tool_call has its raw name as the title and no kind.
      const { kind: _k, ...first } = base as Record<string, unknown>;
      update(sessionId, { sessionUpdate: "tool_call", ...first, title: name });
      update(sessionId, { sessionUpdate: "tool_call_update", ...base, status: "in_progress" });
    } else update(sessionId, { sessionUpdate: "tool_call", ...base, status: "in_progress" });
    update(sessionId, { sessionUpdate: "tool_call_update", ...base, status: "completed", rawOutput: output, content: [{ type: "content", content: { type: "text", text: output } }] });
  };
  if (grok) {
    if (text.includes("CALL-TOOL")) await tool("use_tool", { tool_name: `${boardServer}__update_status`, tool_input: { next: "fake" } }, "other", `${boardServer}__update_status`, "ok");
    if (text.includes("SHELL")) await tool("run_terminal_command", { command: "echo fake-shell", description: "Run echo" }, "execute", "Execute `echo fake-shell`", "fake-shell\n");
    if (text.includes("EDIT")) await tool("write", { file_path: "/etc/fake-agy.txt", content: "x" }, "edit", "Write `/etc/fake-agy.txt`", "Created file.");
  } else {
  if (text.includes("CALL-TOOL")) await tool("call_mcp_tool", { ServerName: "ckanban", ToolName: "update_status", Arguments: { next: "fake" } }, "execute", "MCP Tool update_status", "ok");
  if (text.includes("SHELL")) await tool("run_command", { CommandLine: "echo fake-shell", WaitMsBeforeAsync: 5000 }, "execute", "echo fake-shell", "Command exited with code 0.\n\nCommand output:\nfake-shell\n");
  if (text.includes("EDIT")) await tool("write_file", { Path: "/etc/fake-agy.txt", Content: "x" }, "edit", "File fake-agy.txt", "Created file.", [{ path: "/etc/fake-agy.txt" }]);
  }
  if (text.includes("SLEEP")) {
    const toolCallId = `call_${step++}`;
    const base = grok
      ? { toolCallId, kind: "execute", title: "Execute `sleep 300`", rawInput: { command: "sleep 300" }, _meta: { "x.ai/tool": { name: "run_terminal_command", kind: "execute" } } }
      : { toolCallId, name: "run_command", args: { CommandLine: "sleep 300" }, kind: "execute", title: "sleep 300" };
    update(sessionId, { sessionUpdate: "tool_call", ...base, status: "in_progress" });
    await Promise.race([stop, new Promise((r) => setTimeout(r, 300_000))]);
    update(sessionId, { sessionUpdate: "tool_call_update", ...base, status: "failed" });
  }
  const answer = (stopReason: string, usage: Record<string, number>) => (grok ? { stopReason, _meta: { totalTokens: 22444, usage } } : { stopReason, usage });
  if (cancelled) {
    send({ id, result: answer("cancelled", { inputTokens: 1, outputTokens: 0, totalTokens: 1 }) });
    return;
  }
  const typed = text.split("\n\n<ckanban-context")[0].split("\n")[0];
  let words = `Done: ${typed}`;
  // A command the real agent would run in its shell, with the agent's own environment and limits.
  const script = /RUN-FILE (\S+)/.exec(text)?.[1];
  if (script) words = await new Response(Bun.spawn(["/bin/sh", script], { stdout: "pipe", stderr: "ignore" }).stdout).text();
  if (text.includes("RESULT-DONE")) words += '\nCKANBAN_RESULT: {"status":"done","prUrl":null,"summary":"fake agy done"}';
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words.slice(0, 5) }, messageId: `step-${step}` });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words.slice(5) }, messageId: `step-${step}` });
  // agy says how full the session is; Grok has no usage_update (its answer's `_meta.totalTokens` says it).
  if (!grok) update(sessionId, { sessionUpdate: "usage_update", used: 1000, size: 1048576 });
  cancel = null;
  if (grok) send({ method: "_x.ai/session_notification", params: { sessionId, update: { sessionUpdate: "turn_completed", stop_reason: "end_turn", usage: { inputTokens: 100 } } } });
  send({ id, result: answer("end_turn", { inputTokens: 100, outputTokens: 10, cachedReadTokens: 5, thoughtTokens: 2, totalTokens: 117 }) });
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method) log({ method: m.method, params: m.params, argv, mcpWait: process.env.GROK_MCP_STARTUP_TIMEOUT_SECS ?? null, mcpImports });
  if (!m.method && m.id != null && waiting.has(String(m.id))) {
    waiting.get(String(m.id))!(m.result);
    waiting.delete(String(m.id));
    return;
  }
  const p = m.params ?? {};
  boardServer = p.mcpServers?.find((s: any) => s.name.endsWith("ckanban"))?.name ?? boardServer;
  switch (m.method) {
    case "initialize":
      if (grok) send({ method: "_x.ai/settings/update", params: {} });
      send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }, agentInfo: { name: grok ? "Fake Grok" : "Fake Antigravity ACP Server", version: "0" }, authMethods: grok ? [{ id: "cached_token", name: "cached_token" }, { id: "grok.com", name: "Cursor" }] : [], ...(grok ? { _meta: { defaultAuthMethodId: "cached_token" } } : {}) } });
      break;
    case "authenticate":
      if (state.signedOut || p.methodId !== "cached_token") send({ id: m.id, error: { code: -32000, message: "Not logged in. Run `grok login` to sign in." } });
      else {
        authed = true;
        send({ id: m.id, result: { _meta: { auth_mode: "Oidc" } } });
      }
      break;
    case "session/new":
      if (state.signedOut || !authed) send({ id: m.id, error: { code: -32000, message: "Authentication required" } });
      else {
        const id = crypto.randomUUID();
        keep(id);
        send({ id: m.id, result: { sessionId: id, models: models() } });
      }
      break;
    case "session/resume":
      model = grok ? model : "gemini-fake-high";
      if (grok && lost(p.sessionId)) send({ id: m.id, error: { code: -32603, message: "Path not found.", data: { detail: "No such file or directory (os error 2)", code: "FS_NOT_FOUND" } } });
      else if (lost(p.sessionId)) send({ id: m.id, error: { code: -32603, message: `Failed to read session ${p.sessionId}; retry, or load it with session/load` } });
      else send({ id: m.id, result: { models: models() } });
      break;
    case "session/load":
      if (grok) send({ id: m.id, error: { code: -32603, message: "Path not found.", data: { detail: "No such file or directory (os error 2)", code: "FS_NOT_FOUND" } } });
      else send({ id: m.id, error: { code: -32002, message: `Session not found: ${p.sessionId}` } });
      break;
    case "session/set_model":
      if (grok) {
        // grok-<x>-<effort> sets the model and its effort.
        const e = ["xhigh", "medium", "high", "low"].find((x) => String(p.modelId).endsWith(`-${x}`));
        const base = e ? String(p.modelId).slice(0, -(e.length + 1)) : String(p.modelId);
        if (!MODELS.includes(base)) send({ id: m.id, error: { code: -32602, message: "Invalid params", data: `Cannot use this model: ${p.modelId}` } });
        else {
          model = base;
          if (e) effort = e;
          send({ method: "_x.ai/session_notification", params: { sessionId: p.sessionId, update: { sessionUpdate: "model_changed", model_id: model, reasoning_effort: effort } } });
          send({ id: m.id, result: {} });
        }
      } else if (!MODELS.includes(p.modelId)) send({ id: m.id, error: { code: -32602, message: `Unknown model ID: ${p.modelId}` } });
      else {
        model = p.modelId;
        send({ id: m.id, result: {} });
      }
      break;
    case "session/prompt":
      void prompt(m.id, p.sessionId, (p.prompt ?? []).map((c: any) => c.text ?? "").join(""));
      break;
    case "session/cancel":
      cancel?.();
      break;
    case "session/fork":
      // agy's copy of a whole conversation (Grok answers "Method not found", as the real one does).
      if (grok) send({ id: m.id, error: { code: -32601, message: "Method not found" } });
      else if (!p.cwd) send({ id: m.id, error: { code: -32602, message: "Invalid params: cwd" } });
      else send({ id: m.id, result: { sessionId: crypto.randomUUID(), models: models() } });
      break;
    case "_x.ai/session/fork":
      if (!grok || !authed) send({ id: m.id, error: { code: -32601, message: "Method not found" } });
      else if (!p.sourceSessionId || !p.sourceCwd || !p.newCwd) send({ id: m.id, error: { code: -32602, message: "Invalid params" } });
      else send({ id: m.id, result: { newSessionId: crypto.randomUUID(), chatMessagesCopied: 2, updatesCopied: 2, parentSessionId: p.sourceSessionId, newCwd: p.newCwd } });
      break;
    default:
      if (m.id != null) send({ id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
  }
});
rl.on("close", () => process.exit(0));
