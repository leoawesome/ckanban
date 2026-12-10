#!/usr/bin/env bun
// Fake `agy acp` (Gemini's Antigravity agent over ACP) for tests (Rust `rust/board/tests/acp_fake.rs` and the contract
// daemon's `agy` stub): JSON-RPC 2.0 over stdio, one JSON object per line, as agy 1.5.28 speaks it (see the probe's
// acp-agy.md and `rust/board/src/provider/acp/`). Never reaches Google.
// FAKE_AGY_LOG=<file>: appends one JSON line per request or notification the board sends ({method, params, argv}) and
// per answer the board gives to the fake's own requests ({answer, result}).
// FAKE_AGY_STATE=<file> (JSON, read at start): {signedOut: true} → session/new fails "Authentication required" and
// `agy models` asks to sign in.
// `agy models` prints two model ids with their efforts. A prompt's words pick what it does: CALL-TOOL (a ckanban
// update_status call through `call_mcp_tool`), SHELL (a `run_command`; without --dangerously-skip-permissions it asks
// first, and runs only when allowed), EDIT (asks to write /etc/fake-agy.txt when it may not skip asking), SLEEP (a
// `sleep 300` that waits to be cancelled), LIMIT (the prompt fails with agy's quota words, resetting in 2 hours),
// RESULT-DONE (the answer ends with a done result line). The answer is "Done: <message>".
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const log = (x: unknown) => process.env.FAKE_AGY_LOG && appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(x) + "\n");
const state = process.env.FAKE_AGY_STATE && existsSync(process.env.FAKE_AGY_STATE) ? JSON.parse(readFileSync(process.env.FAKE_AGY_STATE, "utf8")) : {};
const MODELS = ["gemini-fake-high", "gemini-fake-low", "gemini-fake-medium", "gemini-fake-xhigh", "gemini-mini-low"];

if (argv[0] === "models") {
  console.log("Fetching available models...");
  if (state.signedOut) console.log("Error: Please sign in to view available models. Launch the CLI without arguments to sign in.");
  else for (const m of MODELS) console.log(`${m}\tGemini ${m.split("-").at(-1)}`);
  process.exit(0);
}

const skip = argv.includes("--dangerously-skip-permissions");
const send = (m: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...(m as object) }) + "\n");
const update = (sessionId: string, u: Record<string, unknown>) => send({ method: "session/update", params: { sessionId, update: u } });
let model = "gemini-fake-high";
let myId = 0;
const waiting = new Map<string, (r: any) => void>();
const ask = (method: string, params: unknown) =>
  new Promise<any>((resolve) => {
    const id = String(++myId);
    waiting.set(id, resolve);
    send({ id, method, params });
  });
let cancel: (() => void) | null = null;

const models = () => ({ availableModels: MODELS.map((m) => ({ modelId: m, name: m })), currentModelId: model });

async function prompt(id: unknown, sessionId: string, text: string) {
  let cancelled = false;
  const stop = new Promise<void>((r) => {
    cancel = () => {
      cancelled = true;
      r();
    };
  });
  if (text.includes("LIMIT")) {
    send({ id, error: { code: -32603, message: "You've reached your quota limit. Resets in 2h0m0s." } });
    return;
  }
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working on it" }, messageId: "step-1" });
  let step = 2;
  const tool = async (name: string, args: Record<string, unknown>, kind: string, title: string, output: string, locations?: unknown[]) => {
    const toolCallId = `call_${step++}`;
    const base = { toolCallId, name, args, kind, title, rawInput: args, ...(locations ? { locations } : {}) };
    if (!skip) {
      const answer = await ask("session/request_permission", { sessionId, toolCall: { sessionUpdate: "tool_call", ...base, status: "pending" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
      log({ answer: "session/request_permission", tool: name, result: answer });
      if (answer?.outcome?.optionId !== "allow") {
        update(sessionId, { sessionUpdate: "tool_call_update", ...base, status: "failed", rawOutput: "Permission denied" });
        return;
      }
    }
    update(sessionId, { sessionUpdate: "tool_call", ...base, status: "in_progress" });
    update(sessionId, { sessionUpdate: "tool_call_update", ...base, status: "completed", rawOutput: output, content: [{ type: "content", content: { type: "text", text: output } }] });
  };
  if (text.includes("CALL-TOOL")) await tool("call_mcp_tool", { ServerName: "ckanban", ToolName: "update_status", Arguments: { next: "fake" } }, "execute", "MCP Tool update_status", "ok");
  if (text.includes("SHELL")) await tool("run_command", { CommandLine: "echo fake-shell", WaitMsBeforeAsync: 5000 }, "execute", "echo fake-shell", "Command exited with code 0.\n\nCommand output:\nfake-shell\n");
  if (text.includes("EDIT")) await tool("write_file", { Path: "/etc/fake-agy.txt", Content: "x" }, "edit", "File fake-agy.txt", "Created file.", [{ path: "/etc/fake-agy.txt" }]);
  if (text.includes("SLEEP")) {
    const toolCallId = `call_${step++}`;
    const base = { toolCallId, name: "run_command", args: { CommandLine: "sleep 300" }, kind: "execute", title: "sleep 300" };
    update(sessionId, { sessionUpdate: "tool_call", ...base, status: "in_progress" });
    await Promise.race([stop, new Promise((r) => setTimeout(r, 300_000))]);
    update(sessionId, { sessionUpdate: "tool_call_update", ...base, status: "failed" });
  }
  if (cancelled) {
    send({ id, result: { stopReason: "cancelled", usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } } });
    return;
  }
  const typed = text.split("\n\n<ckanban-context")[0].split("\n")[0];
  let words = `Done: ${typed}`;
  if (text.includes("RESULT-DONE")) words += '\nCKANBAN_RESULT: {"status":"done","prUrl":null,"summary":"fake agy done"}';
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words.slice(0, 5) }, messageId: `step-${step}` });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words.slice(5) }, messageId: `step-${step}` });
  update(sessionId, { sessionUpdate: "usage_update", used: 1000, size: 1048576 });
  cancel = null;
  send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 5, thoughtTokens: 2, totalTokens: 117 } } });
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method) log({ method: m.method, params: m.params, argv });
  if (!m.method && m.id != null && waiting.has(String(m.id))) {
    waiting.get(String(m.id))!(m.result);
    waiting.delete(String(m.id));
    return;
  }
  const p = m.params ?? {};
  switch (m.method) {
    case "initialize":
      send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }, agentInfo: { name: "Fake Antigravity ACP Server", version: "0" }, authMethods: [] } });
      break;
    case "session/new":
      if (state.signedOut) send({ id: m.id, error: { code: -32000, message: "Authentication required" } });
      else send({ id: m.id, result: { sessionId: crypto.randomUUID(), models: models() } });
      break;
    case "session/resume":
      model = "gemini-fake-high";
      if (String(p.sessionId).startsWith("00000000")) send({ id: m.id, error: { code: -32603, message: `Failed to read session ${p.sessionId}; retry, or load it with session/load` } });
      else send({ id: m.id, result: { models: models() } });
      break;
    case "session/load":
      send({ id: m.id, error: { code: -32002, message: `Session not found: ${p.sessionId}` } });
      break;
    case "session/set_model":
      if (!MODELS.includes(p.modelId)) send({ id: m.id, error: { code: -32602, message: `Unknown model ID: ${p.modelId}` } });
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
    default:
      if (m.id != null) send({ id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
  }
});
rl.on("close", () => process.exit(0));
