#!/usr/bin/env bun
// Fake `claude` CLI for tests. Behaviour controlled by env:
// FAKE_QUIET=1: the result line says "quiet": true (a quiet schedule's run that found nothing).
// FAKE_VERDICT=passed|problem: the result line carries a test verdict.
// FAKE_MODE=call: see "call" below (FAKE_CALL_MATCH limits it to some runs). FAKE_MODE=ok|fail|limit|budget|slow (FAKE_SLOW_MS, default 30000)|partial|blocked|noresult|background|bgsilent|asks|nosession|overloaded|badrequest|silent, FAKE_PR=<url>, FAKE_ARGS_FILE=<path to append argv JSON>
// FAKE_ONCE_FILE=<path>: overloaded/silent only misbehave on the first run (the file marks it); later runs are ok.
// FAKE_SILENT_MS: how long silent mode goes quiet after init before carrying on (default 30s).
// FAKE_HEARD_FILE=<path>: appends {session, text} for every user message it reads (huddle routing tests).
// FAKE_NO_SAVE=1: stopped before the session transcript is saved (under CLAUDE_CONFIG_DIR, like the real CLI).
// FAKE_START_MS: how long it starts up (SessionStart hooks) before it reads its prompt.
// FAKE_MODE=workflow|workflow-nostop: starts a workflow (a background task) with FAKE_WF_AGENTS helper agents (default 5),
// one every FAKE_WF_STEP_MS (default 20), each writing a transcript in FAKE_WF_DIR that costs $0.04. The host can stop
// it with a stop_task control request (workflow-nostop refuses, like a CLI that can't).
// FAKE_SIDE_FILE=<json>: with FAKE_SIDE_JSON, the first entry of this list whose `match` words are all in the call's
// arguments or prompt answers it: `[{match: [..], text | limit: true, waitFile?}]` (read at each call; waitFile: answer once it exists;
// `<<regex>>` in the text becomes what its first group finds in the prompt).
// FAKE_SIDE_JSON=1: a side call (`-p --output-format json`, e.g. simplify) prints one JSON
// result like the real CLI (text FAKE_SIDE_TEXT, cost $0.002) and exits; without it side calls get stream lines and fail.
// FAKE_PLAN_FILE=<path>: JSON [{match, tools?: [{name, input, say?}] (`say`: a short message before that call), text?, status?}]. A turn whose message contains `match` (the first
// that does) calls those tools (tool use ids tu_plan_<run>_<n>, unique per run) and adds `text` to its reply (ending with `status` when set); that turn's assistant messages
// are saved in the transcript, so the chat shows forms, proposals and blocks (contract tests of the chat). With `results: true`
// each call gets its tool result back, like the real CLI. `calls`: [{method, path, body?, waitFile?}] sent to the board by a quick chat
// (never by a ticket's run) with its live pass, as the board's tools do; each answer is appended to FAKE_CALL_OUT.
// FAKE_UUIDS=1: transcript lines carry a uuid and parentUuid like the real CLI's (rewind and fork need them).
// FAKE_UUIDS=1: every line it saves in the transcript gets a uuid, like the real CLI's (rewind and fork cut there).
// FAKE_TRANSCRIPT=1: it also thinks, runs a Bash call and posts to its huddle, and writes what it emits to the transcript.
// FAKE_SCRIPT_DIR=<dir>: per-ticket scripts (outside-in contract tests, test/contract/runs-*.test.ts). A first prompt
// containing `[fake:<name>]` ties the run's ticket (CKANBAN_TICKET) to <dir>/<name>.json, remembered in
// <dir>/<slug>--<id>.name so later runs of that ticket use it too. The file is a JSON array of steps, one per run: the
// first is taken and removed; none left behaves as FAKE_MODE. A step: { mode?, status?, summary?, text? (the reply, instead of "Work complete."), prUrl?, noiseKb? (that
// many assistant text events of about 1 KB each, for a long run log), files?: {rel: text}
// (written in cwd), tryIt?: string (the result line's tryIt), ideas?: unknown[] (the result line's ideas), way?: string (the result line's way), verdict?: string (the result line's verdict), closeOnMerge?: boolean (the result line's closeOnMerge), quiet?: boolean and acted?: string[] (the result line's quiet and acted), shape?: object (the result line's shape), writes?: {rel: text} (as files, each also named in a Write tool call), sh?: string[] (each run with sh -c in cwd), outputs?: {rel: text} (in CKANBAN_OUTPUT_DIR),
// tools?: [{name, input, id?, result?, error?}] (`id`: else tu_t<n>; each emitted as a tool call and its result (`result`, else "ok"), an error result when error is set; nothing is run),
// drafts?: string[] (the reply as it is typed: each piece as a stream event, FAKE_DRAFT_MS apart, default 100),
// calls?: [{method, path, body?}] (sent to the board with x-ckanban-run: CKANBAN_TICKET and its live pass, `{ticket}` standing for its id; each answer appended to
// <dir>/<name>.out.jsonl as {method, path, status, data}), waitFile?: path (waits until it exists before it ends, so after its calls; a call's own `waitFile` holds that call) }.
// Side calls (`--output-format json`) never take a step. Every run that takes a step appends {name, cwd, ticket, args, prompt} to <dir>/<name>.runs.jsonl.
// FAKE_CONTEXT_GATE=<path>: the board's check of how full a chat is (`-p /context`, started by itself after a run) waits
// until that file exists before it is recorded, and writes <path>.waiting meanwhile (a check that starts late on a busy
// Mac). With it set, a check ends right after it is recorded, so it never holds up the next one.
// FAKE_MERGE=<n> (or `[merge:<n>]` in the first prompt): the first turn ends once n more messages wait unread; they then get one
// turn together, said back as one message with a part for each, like the real CLI (2.1.358). FAKE_MERGE_LOST=1: only the
// first of them is said back.
// With --input-format stream-json it reads user messages from stdin like the real CLI: messages that
// arrive mid-run are picked up at the next step (replayed with --replay-user-messages), later ones
// get their own turn, and it exits at end of input.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

// The board that started it is gone (a test run that was killed): it ends too, whatever it was waiting for.
const startedBy = process.ppid;
setInterval(() => { if (process.ppid !== startedBy) process.exit(1); }, 500).unref();

/** Waits until `file` exists. The test's folder being deleted ends this process: the file can't come any more. No time
 * limit, since a practice board's sample runs wait for as long as the board is open. */
async function fileThere(file: string): Promise<void> {
  const known = existsSync(dirname(file));
  while (!existsSync(file)) {
    if (known && !existsSync(dirname(file))) process.exit(1);
    await Bun.sleep(25);
  }
}

const args = process.argv.slice(2);
// `claude auth status|login` (the board's sign-in strip and sheet), answered before anything is recorded so other tests
// never see these calls. FAKE_AUTH_STATE_FILE=<path> holds "ok" (default: runs out in 30 days), "soon" (in 3 days) or
// "out" (signed out); a successful login writes "ok". `auth login` prints the link and the prompt like Claude Code
// 2.1.328, then reads one line: a code with "good" in it succeeds, any other code is refused; one without "#" is asked again.
// A `.fake-auth` file in the run's CLAUDE_CONFIG_DIR wins over it (one account's own state, with several accounts).
// "bad" makes the status check itself fail (no JSON, exit 1).
// An added account's folder (<data>/claude-accounts/<id>) always has its own state and starts signed out; a code
// "good:<email>#x" signs it in as that address (`.fake-email`, which any config folder may hold; `status` says it).
// `auth logout` only marks that folder signed out. A `.fake-limit` file in the config folder (epoch seconds) puts that
// account at its usage limit until then, for runs and side calls; `.fake-signed-out` makes its runs end "Not logged in".
const configDir = process.env.CLAUDE_CONFIG_DIR ?? "";
const added = configDir.includes("/claude-accounts/");
// With `.fake-side-free` beside it only runs hit that limit, never a small job.
// `.fake-credit` ("<epoch seconds> [rateLimitType]") puts the account past its limit with extra credit on: until then every
// run and side call says so in the real event (creditEvent) and works on for FAKE_CREDIT_MS (default 2500) unless stopped.
const accountLimit = (() => {
  if (!configDir || !existsSync(`${configDir}/.fake-limit`)) return null;
  const until = Number(require("node:fs").readFileSync(`${configDir}/.fake-limit`, "utf8"));
  return until * 1000 > Date.now() ? until : null;
})();
const accountCredit = (() => {
  if (!configDir || !existsSync(`${configDir}/.fake-credit`)) return null;
  const [until, type = "five_hour"] = require("node:fs").readFileSync(`${configDir}/.fake-credit`, "utf8").split(" ");
  return Number(until) * 1000 > Date.now() ? { until: Number(until), type } : null;
})();
// The event of a real run on 2026-12-04 (ticket t_20261112_h6um, run 93), with this account's reset and window.
function creditEvent(session: string) {
  const { until: resetsAt, type } = accountCredit!;
  const wide = type === "five_hour";
  return { type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt, rateLimitType: type, overageStatus: "allowed", overageResetsAt: resetsAt + 2_386_800, isUsingOverage: true, overageInUse: true, unifiedWindows: {
    five_hour: wide ? { utilization: 1, resetsAt, status: "rejected", surpassedThreshold: 1 } : { utilization: 0.4, resetsAt: resetsAt - 60, status: "allowed" },
    seven_day: { utilization: 0.28, resetsAt: resetsAt + 194_400, status: "allowed" }, ...(wide ? {} : { [type]: { utilization: 1, resetsAt, status: "rejected" } }),
  } }, uuid: "9532e310-389f-436b-a725-90ca174e8de1", session_id: session };
}
// `.fake-model` ("claude-opus-5-6"): the model a run says it got.
const defaultModel = configDir && existsSync(`${configDir}/.fake-model`) ? { model: require("node:fs").readFileSync(`${configDir}/.fake-model`, "utf8") } : {};
const accountOut = !!configDir && existsSync(`${configDir}/.fake-signed-out`);
if (args[0] === "auth") {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const own = configDir ? `${configDir}/.fake-auth` : "";
  const file = own && (added || existsSync(own)) ? own : process.env.FAKE_AUTH_STATE_FILE;
  let state = added ? "out" : "ok";
  try { if (file) state = readFileSync(file, "utf8").trim() || "ok"; } catch { /* no file: signed in */ }
  if (args[1] === "status" && state === "bad") {
    process.stderr.write("something went wrong\n");
    process.exit(1);
  }
  if (args[1] === "status") {
    const days = state === "soon" ? 2.5 : 30;
    const out = state === "out" ? { loggedIn: false, authMethod: "none" } : { loggedIn: true, authMethod: "claude.ai", loginExpiresAt: process.env.FAKE_AUTH_EXPIRES_AT ?? new Date(Date.now() + days * 86_400_000).toISOString(), ...(existsSync(`${configDir}/.fake-email`) ? { email: readFileSync(`${configDir}/.fake-email`, "utf8"), orgId: "org-1" } : {}) };
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    process.exit(state === "out" ? 1 : 0);
  }
  if (args[1] === "logout") {
    if (file) writeFileSync(file, "out");
    process.stdout.write("Successfully logged out from your Anthropic account.\n");
    process.exit(0);
  }
  if (args[1] === "login") {
    process.stdout.write("Opening browser to sign in…\nIf the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&state=fake\nPaste code here if prompted > ");
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of Bun.stdin.stream()) {
      buf += decoder.decode(chunk);
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.includes("#")) { process.stdout.write("That doesn't look like the full code. Copy all of it, including the # in the middle.\n"); continue; }
        if (line.includes("good")) {
          if (file) writeFileSync(file, "ok");
          const email = /good:([^#]+)#/.exec(line)?.[1];
          if (email) writeFileSync(`${configDir}/.fake-email`, email);
          process.stdout.write("Login successful.\n");
          process.exit(0);
        }
        process.stdout.write("Couldn't log in: That code wasn't accepted.\n");
        process.exit(1);
      }
    }
    process.exit(1);
  }
  process.exit(1);
}
// FAKE_ENV_KEYS=A,B: the args file also records those environment variables (null when unset); FAKE_ENV_PREFIXES=A_,B_:
// every variable whose name starts with one of them (launch-golden.test.ts records what each kind of run is given).
function recordedEnv(): Record<string, string | null> | undefined {
  const keys = (process.env.FAKE_ENV_KEYS ?? "").split(",").filter(Boolean);
  const prefixes = (process.env.FAKE_ENV_PREFIXES ?? "").split(",").filter(Boolean);
  if (!keys.length && !prefixes.length) return undefined;
  const out: Record<string, string | null> = Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null]));
  for (const k of Object.keys(process.env).sort()) if (prefixes.some((p) => k.startsWith(p))) out[k] = process.env[k]!;
  return out;
}
// A small job streams its events while "Use extra credit" is off; it never reads messages from stdin.
// One with texts after its prompt (what was looked up) gets them as one message with a part for each.
const sideStream = args.includes("--no-session-persistence") && args[args.indexOf("--output-format") + 1] === "stream-json";
if (process.env.FAKE_SIDE_JSON && args.includes("--output-format") && (sideStream || args[args.indexOf("--output-format") + 1] === "json")) {
  const picks: { match: string[]; text?: string; limit?: boolean; waitFile?: string }[] = process.env.FAKE_SIDE_FILE ? JSON.parse(readFileSync(process.env.FAKE_SIDE_FILE, "utf8")) : [];
  const asked = process.env.FAKE_SIDE_STDIN || picks.length ? await Bun.stdin.text() : null;
  const pick = picks.find((p) => p.match.every((m) => args.join("\n").includes(m) || asked!.includes(m)));
  // FAKE_ARGS_SIDE=1: side calls are recorded in FAKE_ARGS_FILE too (with their stdin as the prompt).
  if (process.env.FAKE_ARGS_FILE && process.env.FAKE_ARGS_SIDE) {
    const env = recordedEnv();
    appendFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify({ args, cwd: process.cwd(), prompt: asked, side: true, ...(env ? { env } : {}) }) + "\n");
  }
  if (pick?.waitFile) await fileThere(pick.waitFile);
  if (pick?.limit) {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "You've hit your weekly limit · resets 5am", total_cost_usd: 0, session_id: "side" }) + "\n");
    process.exit(1);
  }
  if (accountLimit && !existsSync(`${configDir}/.fake-side-free`)) {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: `You've hit your session limit · resets |${accountLimit}`, total_cost_usd: 0, session_id: "side" }) + "\n");
    process.exit(1);
  }
  if (sideStream) process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "side", model: "claude-haiku-5-5" }) + "\n");
  if (accountCredit && !existsSync(`${configDir}/.fake-side-free`)) {
    if (sideStream) process.stdout.write(JSON.stringify(creditEvent("side")) + "\n");
    await Bun.sleep(Number(process.env.FAKE_CREDIT_MS ?? 2500));
  }
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: pick?.text?.replace(/<<(.+?)>>/g, (_, re) => new RegExp(re).exec(asked ?? "")?.[1] ?? "") ?? process.env.FAKE_SIDE_TEXT ?? "In plain words: it is done.", total_cost_usd: 0.002, session_id: "side" }) + "\n");
  process.exit(0);
}
const streamIn = args.includes("--input-format");
const replay = args.includes("--replay-user-messages");

// FAKE_INIT_SKILLS=a,b: skills (also offered as slash commands) the init event reports, like Claude Code's bundled ones.
const fakeSkills = (process.env.FAKE_INIT_SKILLS ?? "").split(",").filter(Boolean);
const initSkills = fakeSkills.length ? { skills: fakeSkills, slash_commands: fakeSkills } : {};

const inbox: string[] = [];
// Answers to control requests (permission asks), by request id.
const answers = new Map<string, any>();
// Control requests the host sent (stop_task).
const controls: any[] = [];
let eof = false;
let wake = (): void => {};
if (streamIn) {
  (async () => {
    const decoder = new TextDecoder();
    let buf = "";
    const line = (l: string) => {
      if (!l.trim()) return;
      const m = JSON.parse(l);
      if (m.type === "control_response") return void answers.set(m.response.request_id, m.response);
      if (m.type === "control_request") return void controls.push(m);
      inbox.push(m.message.content.map((c: any) => c.text ?? "").join(""));
    };
    for await (const chunk of Bun.stdin.stream()) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        line(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
      wake();
    }
    line(buf);
    eof = true;
    wake();
  })();
}
async function nextMessage(): Promise<string | null> {
  while (!inbox.length && !eof) await new Promise<void>((r) => (wake = r));
  return inbox.shift() ?? null;
}
const heard: string[] = [];
/** `uuid`: the message's id in the transcript, which the real CLI's replay of it carries too. */
function take(text: string, uuid?: string) {
  heard.push(text);
  if (process.env.FAKE_HEARD_FILE) appendFileSync(process.env.FAKE_HEARD_FILE, JSON.stringify({ session: sessionId, text, env: process.env.CKANBAN_HUDDLE_AGENT ?? null }) + "\n");
  if (replay) emit({ type: "user", ...(uuid ? { uuid } : {}), message: { role: "user", content: [{ type: "text", text }] }, isReplay: true });
}
/** Messages that waited for a turn and get it together. */
function takeMerged(texts: string[]) {
  heard.push(...texts);
  const said = process.env.FAKE_MERGE_LOST ? texts.slice(0, 1) : texts;
  if (replay) emit({ type: "user", uuid: crypto.randomUUID(), message: { role: "user", content: said.map((text) => ({ type: "text", text })) }, isReplay: true });
}
/** Pick up messages sent while "working", as the real CLI does between steps. */
function drain() {
  if (merge) return;
  while (inbox.length) take(inbox.shift()!);
}

const first = streamIn ? await nextMessage() : null;
const merge = Number(process.env.FAKE_MERGE ?? /\[merge:(\d+)\]/.exec(first ?? "")?.[1] ?? 0);
const gate = process.env.FAKE_CONTEXT_GATE;
if (gate && args.includes("/context") && !existsSync(gate)) {
  appendFileSync(`${gate}.waiting`, "1\n");
  await fileThere(gate);
}
// Side calls (`--output-format json`, e.g. the context check) never take a step, and are recorded with `side: true`: the
// context check has its ticket in its environment, so a test looking for the ticket's run would else take it for one.
const sideCall = args.includes("--output-format") && args[args.indexOf("--output-format") + 1] === "json";
if (process.env.FAKE_ARGS_FILE) {
  // FAKE_ENV_KEYS / FAKE_ENV_PREFIXES: also records those environment variables (see recordedEnv).
  const env = recordedEnv();
  appendFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify({
    args, cwd: process.cwd(), prompt: first,
    ...(sideCall ? { side: true } : {}),
    ...(env ? { env } : {}),
  }) + "\n");
}
if (gate && args.includes("/context")) process.exit(0);
type Step = { mode?: string; status?: string; summary?: string; text?: string; tryIt?: string; ideas?: unknown[]; way?: string; closeOnMerge?: boolean; quiet?: boolean; acted?: string[]; verdict?: string; shape?: object; prUrl?: string; noiseKb?: number; files?: Record<string, string>; writes?: Record<string, string>; sh?: string[]; outputs?: Record<string, string>;
  tools?: { id?: string; name: string; input: Record<string, unknown>; result?: string; error?: string }[]; drafts?: string[];
  calls?: { method: string; path: string; body?: unknown; waitFile?: string }[]; waitFile?: string; limitResetInS?: number };
let scriptName: string | null = null;
let step: Step | null = null;
// A run on an account at its limit takes no step: the next account's run does.
if (process.env.FAKE_SCRIPT_DIR && process.env.CKANBAN_TICKET && !sideCall) {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const dir = process.env.FAKE_SCRIPT_DIR;
  const tie = `${dir}/${process.env.CKANBAN_TICKET.replace("/", "--")}.name`;
  scriptName = /\[fake:([\w-]+)\]/.exec(first ?? "")?.[1] ?? (existsSync(tie) ? readFileSync(tie, "utf8").trim() : null);
  if (scriptName) writeFileSync(tie, scriptName);
  if (scriptName && !accountLimit && !accountOut) {
    const file = `${dir}/${scriptName}.json`;
    const steps: Step[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    step = steps.shift() ?? null;
    if (step) {
      writeFileSync(file, JSON.stringify(steps));
      appendFileSync(`${dir}/${scriptName}.runs.jsonl`, JSON.stringify({ name: scriptName, cwd: process.cwd(), ticket: process.env.CKANBAN_TICKET, args, prompt: first }) + "\n");
    }
  }
}
type Plan = { match: string; tools?: { name: string; input: unknown; say?: string }[]; text?: string; status?: string; results?: boolean; calls?: { method: string; path: string; body?: unknown; waitFile?: string }[] };
function planFor(msg: string | null): Plan | null {
  const f = process.env.FAKE_PLAN_FILE;
  if (!f || msg === null || !existsSync(f)) return null;
  const list: Plan[] = JSON.parse(require("node:fs").readFileSync(f, "utf8"));
  return list.find((p) => msg.includes(p.match)) ?? null;
}
let plan = planFor(first);
let planTool = 0;
// Unique per run (the counter restarts in every process), so two runs on one ticket never share a card id.
const planRun = `${Date.now().toString(36)}${process.pid.toString(36)}`;
/** The plan's tool calls for this turn, saved in the transcript by emit(). */
function planTools() {
  for (const t of plan?.tools ?? []) {
    const id = `tu_plan_${planRun}_${++planTool}`;
    if (t.say) {
      emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t.say } } });
      emit({ type: "assistant", message: { content: [{ type: "text", text: t.say }] } });
    }
    emit({ type: "assistant", message: { content: [{ type: "tool_use", id, name: t.name, input: t.input }] } });
    if (plan?.results) emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "Shown to the user." }] } });
  }
}
// FAKE_BLOCK_MATCH: runs whose first prompt contains this text end "blocked" (per-ticket behaviour in one test).
// FAKE_CALL_MATCH: only runs whose first prompt contains this text are in "call" mode; the others are "ok" (so the
// tickets a call creates don't replay the calls when the board starts them). A script step's mode wins over both.
// FAKE_LIMIT_AGENT=<handle>: a huddle helper run of that handle (CKANBAN_HUDDLE_AGENT) hits the usage limit, only its
// first time when FAKE_LIMIT_ONCE_FILE=<path> is set (the file marks it); FAKE_LIMIT_TEXT or FAKE_LIMIT_RESET_IN_S
// says when it resets.
const limitAgent = (() => {
  const want = process.env.FAKE_LIMIT_AGENT;
  if (!want || process.env.CKANBAN_HUDDLE_AGENT?.split("/")[1] !== want) return false;
  const once = process.env.FAKE_LIMIT_ONCE_FILE;
  if (!once) return true;
  if (existsSync(once)) return false;
  appendFileSync(once, "1");
  return true;
})();
// FAKE_SIGNED_OUT_AGENT=<handle>: that huddle helper's runs end as a signed-out Claude's do, whatever `auth status` says.
const signedOutAgent = !!process.env.FAKE_SIGNED_OUT_AGENT && process.env.CKANBAN_HUDDLE_AGENT?.split("/")[1] === process.env.FAKE_SIGNED_OUT_AGENT;
// `[limit:<n>]` in the first prompt: a run without a script (a chat guest has none) hits the limit, reset in n seconds.
const limitToken = /\[limit:(-?\d+)\]/.exec(first ?? "")?.[1];
const mode = signedOutAgent || accountOut ? "signedout" : limitAgent || accountLimit ? "limit" : step?.mode ?? (limitToken ? "limit" : process.env.FAKE_BLOCK_MATCH && first?.includes(process.env.FAKE_BLOCK_MATCH) ? "blocked"
  : process.env.FAKE_CALL_MATCH ? (first?.includes(process.env.FAKE_CALL_MATCH) ? "call" : "ok")
  : process.env.FAKE_MODE ?? "ok");
const idx = Math.max(args.indexOf("--session-id"), args.indexOf("--resume"));
const sessionId = idx >= 0 ? args[idx + 1] : "none";

const stepMs = Number(process.env.FAKE_STEP_MS ?? 0);

const transcriptFile = process.env.CLAUDE_CONFIG_DIR && sessionId !== "none" && !process.env.FAKE_NO_SAVE
  ? `${process.env.CLAUDE_CONFIG_DIR}/projects/${process.cwd().replace(/[^a-zA-Z0-9]/g, "-")}/${sessionId}.jsonl`
  : null;

let lastUuid: string | null = null;
/** uuid and parentUuid for the next transcript line (FAKE_UUIDS), chained like the real CLI's. */
function lineIds(): { uuid?: string; parentUuid?: string | null } {
  if (!process.env.FAKE_UUIDS) return {};
  const uuid = crypto.randomUUID();
  const ids = { uuid, parentUuid: lastUuid };
  lastUuid = uuid;
  return ids;
}
function lineUuid(): { uuid?: string } {
  return process.env.FAKE_UUIDS ? { uuid: crypto.randomUUID() } : {};
}

function emit(obj: any) {
  process.stdout.write(JSON.stringify(obj) + "\n");
  // Like the real CLI's transcript: assistant blocks and tool results, with timestamps.
  if ((process.env.FAKE_TRANSCRIPT || plan) && transcriptFile && (obj.type === "assistant" || obj.type === "user") && !obj.isReplay) {
    appendFileSync(transcriptFile, JSON.stringify({ ...obj, ...lineIds(), sessionId, timestamp: new Date().toISOString() }) + "\n");
  }
}

if (mode === "fail") {
  process.stderr.write("boom: something failed\n");
  process.exit(1);
}
// The real CLI's answer to --resume with a session it has no transcript for.
if (args.includes("--resume") && (mode === "nosession" || (process.env.CLAUDE_CONFIG_DIR && !existsSync(`${process.env.CLAUDE_CONFIG_DIR}/projects/${process.cwd().replace(/[^a-zA-Z0-9]/g, "-")}/${sessionId}.jsonl`)))) {
  emit({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: sessionId, errors: [`No conversation found with session ID: ${sessionId}`] });
  process.exit(1);
}

if (process.env.FAKE_START_MS) await Bun.sleep(Number(process.env.FAKE_START_MS));
emit({ type: "system", subtype: "init", session_id: sessionId, cwd: process.cwd(), ...initSkills, ...defaultModel });
// Like the real CLI, save the transcript where --resume looks for it (only under a test's own CLAUDE_CONFIG_DIR).
let firstUuid: string | undefined;
if (process.env.CLAUDE_CONFIG_DIR && sessionId !== "none" && !process.env.FAKE_NO_SAVE) {
  const { mkdirSync } = await import("node:fs");
  const dir = `${process.env.CLAUDE_CONFIG_DIR}/projects/${process.cwd().replace(/[^a-zA-Z0-9]/g, "-")}`;
  mkdirSync(dir, { recursive: true });
  if (process.env.FAKE_UUIDS && existsSync(`${dir}/${sessionId}.jsonl`)) {
    // A resumed session's lines chain on from the transcript's last one.
    const { readFileSync } = await import("node:fs");
    const prev = readFileSync(`${dir}/${sessionId}.jsonl`, "utf8").split("\n").filter(Boolean).at(-1);
    lastUuid = prev ? JSON.parse(prev).uuid ?? null : null;
  }
  const ids = lineIds();
  firstUuid = ids.uuid;
  appendFileSync(`${dir}/${sessionId}.jsonl`, JSON.stringify({ type: "user", ...ids, sessionId, cwd: process.cwd(), message: { role: "user", content: first ?? "" } }) + "\n");
}
if (first !== null) take(first, firstUuid);

// Past the limit on extra credit: the reply goes on (a step of work after the event) unless the board stops it.
if (accountCredit) {
  emit(creditEvent(sessionId));
  await Bun.sleep(Number(process.env.FAKE_CREDIT_MS ?? 2500));
  emit({ type: "assistant", message: { content: [{ type: "text", text: "Working on extra credit." }] } });
}

if (process.env.CKANBAN_QUICK_CHAT && !sideCall) {
  for (const c of plan?.calls ?? []) {
    if (c.waitFile) await fileThere(c.waitFile);
    const res = await fetch(`http://127.0.0.1:${process.env.CKANBAN_PORT}${c.path}`, {
      method: c.method,
      headers: { "x-ckanban-quick-chat": process.env.CKANBAN_QUICK_CHAT, "x-ckanban-team-pass": process.env.CKANBAN_TEAM_TOKEN ?? "", "content-type": "application/json" },
      body: c.method === "GET" ? undefined : JSON.stringify(c.body ?? {}),
    }).catch((e) => new Response(String(e), { status: 599 }));
    if (process.env.FAKE_CALL_OUT) appendFileSync(process.env.FAKE_CALL_OUT, JSON.stringify({ method: c.method, path: c.path, status: res.status, text: await res.text() }) + "\n");
  }
}

// The step's work (FAKE_SCRIPT_DIR): files, shell commands, outputs, board calls, then an optional wait.
if (step) {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const put = (base: string, files: Record<string, string>) => {
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(`${base}/${rel}`), { recursive: true });
      writeFileSync(`${base}/${rel}`, text);
    }
  };
  if (step.files) put(process.cwd(), step.files);
  // `writes`: written like `files`, and each named in a Write tool call, as the real CLI's edits are (the run's log
  // then lists them, which a folder without version history relies on).
  if (step.writes) {
    put(process.cwd(), step.writes);
    for (const rel of Object.keys(step.writes)) {
      emit({ type: "assistant", message: { content: [{ type: "tool_use", id: `tu_w_${rel}`, name: "Write", input: { file_path: `${process.cwd()}/${rel}` } }] } });
    }
  }
  (step.tools ?? []).forEach((t, i) => {
    const id = t.id ?? `tu_t${i}`;
    emit({ type: "assistant", message: { content: [{ type: "tool_use", id, name: t.name, input: t.input }] } });
    emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !!t.error, content: t.error ?? t.result ?? "ok" }] } });
  });
  if (step.drafts) emit({ type: "stream_event", event: { type: "message_start" } });
  for (const piece of step.drafts ?? []) {
    emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } } });
    await Bun.sleep(Number(process.env.FAKE_DRAFT_MS ?? 100));
  }
  for (const cmd of step.sh ?? []) {
    const r = Bun.spawnSync(["sh", "-c", cmd], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) process.stderr.write(`fake step: ${cmd} failed: ${r.stderr.toString()}\n`);
  }
  if (step.outputs && process.env.CKANBAN_OUTPUT_DIR) put(process.env.CKANBAN_OUTPUT_DIR, step.outputs);
  // `{ticket}` in a call's path or body is the run's own ticket id.
  const own = process.env.CKANBAN_TICKET!.split("/")[1];
  for (const c of (JSON.parse(JSON.stringify(step.calls ?? []).replaceAll("{ticket}", own)) as NonNullable<Step["calls"]>)) {
    if (c.waitFile) await fileThere(c.waitFile);
    const res = await fetch(`http://127.0.0.1:${process.env.CKANBAN_PORT}${c.path}`, {
      method: c.method,
      // Always a JSON body on writes, like the MCP tools (the board answers 415 without one).
      // As the board's own tools send it: which run this is, and its live pass.
      headers: { "x-ckanban-run": process.env.CKANBAN_TICKET!, "x-ckanban-team-pass": process.env.CKANBAN_TEAM_TOKEN ?? "", ...(c.method === "GET" ? {} : { "content-type": "application/json" }) },
      body: c.method === "GET" ? undefined : JSON.stringify(c.body ?? {}),
    }).catch((e) => new Response(JSON.stringify({ error: String(e) }), { status: 599 }));
    const text = await res.text();
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {}
    appendFileSync(`${process.env.FAKE_SCRIPT_DIR}/${scriptName}.out.jsonl`, JSON.stringify({ method: c.method, path: c.path, status: res.status, data }) + "\n");
  }
  for (let i = 0; i < (step.noiseKb ?? 0); i++) emit({ type: "assistant", message: { content: [{ type: "text", text: `note ${i} ${"x".repeat(1000)}` }] } });
  if (step.waitFile) await fileThere(step.waitFile);
}

// The real CLI when the account's spend limit is hit: a synthetic API-error message, an is_error result, exit 1.
if (mode === "limit") {
  const partial = process.env.FAKE_LIMIT_PARTIAL;
  if (partial) emit({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: partial }] } });
  // FAKE_LIMIT_TOOL=<name>: the reply had already used this tool when the limit hit.
  const used = process.env.FAKE_LIMIT_TOOL;
  if (used) emit({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_limit", name: used, input: {} }] } });
  // FAKE_LIMIT_RESET_IN_S=<n> (or a step's limitResetInS): the limit resets n seconds from now ("resets |<epoch seconds>").
  if (accountLimit && process.env.FAKE_LIMIT_WAIT_FILE) await fileThere(process.env.FAKE_LIMIT_WAIT_FILE);
  const resetIn = accountLimit ? accountLimit - Math.floor(Date.now() / 1000) : step?.limitResetInS ?? limitToken ?? process.env.FAKE_LIMIT_RESET_IN_S;
  const text = resetIn !== undefined && resetIn !== "" ? `You've hit your session limit · resets |${Math.floor(Date.now() / 1000) + Number(resetIn)}` : process.env.FAKE_LIMIT_TEXT ?? "You've hit your individual spend limit · run /usage-credits to raise it, or visit claude.ai/admin-settings/usage · your session limit resets 4am (Asia/Kuala_Lumpur)";
  emit({ type: "assistant", message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] }, error: "rate_limit", is_api_error_message: true });
  // The real CLI saves its limit message in the conversation too.
  if (accountLimit && transcriptFile && !process.env.FAKE_TRANSCRIPT && !plan) {
    appendFileSync(transcriptFile, JSON.stringify({ type: "assistant", ...lineIds(), sessionId, timestamp: new Date().toISOString(), isApiErrorMessage: true, message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] } }) + "\n");
  }
  emit({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: text, session_id: sessionId });
  process.exit(1);
}

// The real CLI when it is signed out (2.1.346): a synthetic message, an is_error result and exit 1, but only once its
// input closes: a run kept open (--input-format stream-json) sits there until then.
if (mode === "signedout") {
  // FAKE_LIMIT_TOOL here too: the reply had used this tool when the sign-in went.
  const used = process.env.FAKE_LIMIT_TOOL;
  if (used) emit({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "tu_out", name: used, input: {} }] } });
  const text = "Not logged in · Please run /login";
  emit({ type: "assistant", message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] }, error: "authentication_failed", is_api_error_message: true });
  emit({ type: "result", subtype: "success", is_error: true, result: text, total_cost_usd: 0, session_id: sessionId });
  while (streamIn && (await nextMessage()) !== null) { /* until the board closes it */ }
  process.exit(1);
}

// The real CLI when a run reaches --max-budget-usd: an error_max_budget_usd result, exit 1.
if (mode === "budget" && args.includes("--max-budget-usd")) {
  const cap = args[args.indexOf("--max-budget-usd") + 1];
  emit({ type: "result", subtype: "error_max_budget_usd", is_error: true, terminal_reason: "budget_exhausted", total_cost_usd: 0.06, session_id: sessionId, errors: [`Reached maximum budget ($${cap})`] });
  process.exit(1);
}
// First run only with FAKE_ONCE_FILE (later runs behave): a passing API error or a silence.
const onceFile = process.env.FAKE_ONCE_FILE;
const firstTime = !onceFile || !existsSync(onceFile);
if (onceFile && firstTime) appendFileSync(onceFile, "1");
// The real CLI giving up on an overloaded API (or a lasting 400): a synthetic API-error message, an is_error result, exit 1.
if ((mode === "overloaded" && firstTime) || mode === "badrequest") {
  const [text, status] = mode === "overloaded"
    ? ["API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}", 529]
    : ["API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"prompt is too long\"}}", 400];
  emit({ type: "assistant", message: { model: "<synthetic>", role: "assistant", content: [{ type: "text", text }] }, error: "unknown", is_api_error_message: true });
  emit({ type: "result", subtype: "success", is_error: true, api_error_status: status, result: text, session_id: sessionId });
  process.exit(1);
}
// A hung tool call: no output at all for a while.
if (mode === "silent" && firstTime) await Bun.sleep(Number(process.env.FAKE_SILENT_MS ?? 30000));

// one event split across two chunks to exercise line buffering
const split = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: `${process.cwd()}/src/app.ts` } }] } }) + "\n";
process.stdout.write(split.slice(0, 20));
await Bun.sleep(20);
process.stdout.write(split.slice(20));
process.stdout.write("not json line\n");

if (stepMs) {
  for (const cmd of ["npm install", "npm test"]) {
    await Bun.sleep(stepMs);
    emit({ type: "assistant", message: { content: [{ type: "tool_use", id: cmd, name: "Bash", input: { command: cmd } }] } });
    await Bun.sleep(stepMs);
    emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: cmd, content: `ok: ${cmd}` }] } });
    drain();
  }
}

if (process.env.FAKE_TRANSCRIPT) {
  emit({ type: "assistant", message: { content: [{ type: "text", text: "Checking how rows are built." }] } });
  emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu_ls", name: "Bash", input: { command: "ls src" } }] } });
  emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_ls", content: "app.ts\nlib.ts" }] } });
  emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu_post", name: "mcp__ckanban__huddle_post", input: { text: "@main found it" } }] } });
  emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_post", content: [{ type: "text", text: "Posted #7 as @qa." }] }] } });
}

// FAKE_ASK_KEYS=<ask_keys input JSON>: every run calls ask_keys (tool use id tu_keys), saved in the transcript, so the
// chat shows a key box.
if (process.env.FAKE_ASK_KEYS) {
  const ask = { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_keys", name: "mcp__ckanban__ask_keys", input: JSON.parse(process.env.FAKE_ASK_KEYS) }] } };
  emit(ask);
  if (!process.env.FAKE_TRANSCRIPT && transcriptFile) appendFileSync(transcriptFile, JSON.stringify({ ...ask, sessionId, timestamp: new Date().toISOString() }) + "\n");
}

// FAKE_ASK_CONNECTION=<ask_connection input JSON>: every run calls ask_connection (tool use id FAKE_ASK_CONNECTION_ID, by
// default tu_connect), saved in the transcript, so the chat shows a connect box.
if (process.env.FAKE_ASK_CONNECTION) {
  const ask = { type: "assistant", message: { content: [{ type: "tool_use", id: process.env.FAKE_ASK_CONNECTION_ID || "tu_connect", name: "mcp__ckanban__ask_connection", input: JSON.parse(process.env.FAKE_ASK_CONNECTION) }] } };
  emit(ask);
  if (!process.env.FAKE_TRANSCRIPT && transcriptFile) appendFileSync(transcriptFile, JSON.stringify({ ...ask, sessionId, timestamp: new Date().toISOString() }) + "\n");
}

planTools();

// Calls the board's API the way a run's shell could: no run header, at CKANBAN_PORT as the run got it. FAKE_CALLS_FILE
// holds [{method, path, headers?, body?, waitFile?}] (waitFile: the call waits until that file exists; a header value "$CKANBAN_ASK" is this run's ask_ticket pass; a call that names its run (x-ckanban-run) also sends the run's live pass, as the board's tools do, unless it has `noPass`); each answer {method, path, status, text} is appended to FAKE_CALL_OUT (JSON lines).
if (mode === "call" && process.env.FAKE_CALLS_FILE && process.env.FAKE_CALL_OUT) {
  const { readFileSync } = await import("node:fs");
  const calls: { method: string; path: string; headers?: Record<string, string>; body?: unknown; waitFile?: string; noPass?: boolean }[] = JSON.parse(readFileSync(process.env.FAKE_CALLS_FILE, "utf8"));
  for (const c of calls) {
    if (c.waitFile) await fileThere(c.waitFile);
    const res = await fetch(`http://127.0.0.1:${process.env.CKANBAN_PORT}${c.path}`, {
      method: c.method,
      // A header value "$CKANBAN_ASK" stands for this run's ask_ticket pass.
      headers: { ...(c.body === undefined ? {} : { "content-type": "application/json" }), ...(c.headers?.["x-ckanban-run"] && !c.noPass ? { "x-ckanban-team-pass": process.env.CKANBAN_TEAM_TOKEN ?? "" } : {}), ...Object.fromEntries(Object.entries(c.headers ?? {}).map(([k, v]) => [k, v === "$CKANBAN_ASK" ? process.env.CKANBAN_ASK ?? "" : v])) },
      body: c.body === undefined ? undefined : JSON.stringify(c.body),
    }).catch((e) => new Response(String(e), { status: 599 }));
    appendFileSync(process.env.FAKE_CALL_OUT, JSON.stringify({ method: c.method, path: c.path, status: res.status, text: await res.text() }) + "\n");
  }
}

if (mode === "child") {
  const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  if (process.env.FAKE_CHILD_PID_FILE) appendFileSync(process.env.FAKE_CHILD_PID_FILE, String(child.pid));
  await Bun.sleep(30000);
}

if (mode === "slow") {
  await Bun.sleep(Number(process.env.FAKE_SLOW_MS ?? 30000));
}

// Starts writing its reply, then hangs (a restart cuts it off mid-reply).
if (mode === "partial") {
  emit({ type: "stream_event", event: { type: "message_start" } });
  emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half a repl" } } });
  await Bun.sleep(30000);
}

// Makes a model call (its usage record comes), then hangs with no result line (Stop or a crash ends it).
if (mode === "usage-hang") {
  emit({ type: "stream_event", event: { type: "message_start", message: { id: "msg_hang", model: "claude-opus-5-5", usage: { input_tokens: 1000, output_tokens: 1 } } } });
  emit({ type: "assistant", message: { id: "msg_hang", model: "claude-opus-5-5", content: [{ type: "text", text: "Looking" }], usage: { input_tokens: 1000, output_tokens: 200 } } });
  if (process.env.FAKE_MARK_FILE) appendFileSync(process.env.FAKE_MARK_FILE, "sent\n");
  await Bun.sleep(30000);
}

// Asks the host for permission like the real CLI does with --permission-prompt-tool stdio.
const decisions: string[] = [];
if (mode === "asks") {
  const asks = [["c1", "mcp__claude-in-chrome__navigate"], ["c2", "Bash"], ["c3", "other"], ["c4", "mcp__ckanban__move_ticket"]];
  for (const [id, tool] of asks) {
    emit({ type: "control_request", request_id: id, request: tool === "other"
      ? { subtype: "elicitation" }
      : { subtype: "can_use_tool", tool_name: tool, input: { url: "https://example.com" }, tool_use_id: `t_${id}` } });
  }
  while (answers.size < asks.length && !eof) await new Promise<void>((r) => (wake = r));
  for (const [id, tool] of asks) {
    const a = answers.get(id);
    decisions.push(`${tool}=${a?.subtype === "error" ? "error" : a?.response?.behavior}`);
  }
}

if (mode === "workflow" || mode === "workflow-nostop") {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const dir = `${process.env.FAKE_WF_DIR}/subagents/workflows/wf_fake`;
  mkdirSync(dir, { recursive: true });
  const script = "export const meta = { name: 'fake-review', description: 'Review then sum up', phases: [{ title: 'Review' }, { title: 'Sum up' }] }";
  emit({ type: "assistant", message: { id: "msg_wf", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "tu_wf", name: "Workflow", input: { script } }], usage: { input_tokens: 1000, output_tokens: 10 } } });
  emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_wf", content: `Workflow launched in background. Task ID: wtask1\nSummary: Review then sum up\nTranscript dir: ${dir}\nRun ID: wf_fake` }] } });
  emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "wtask1", task_type: "local_workflow", description: "Review then sum up" }] });
  appendFileSync(`${dir}/journal.jsonl`, JSON.stringify({ type: "launched" }) + "\n");
  const n = Number(process.env.FAKE_WF_AGENTS ?? 5);
  let end = "completed";
  for (let i = 1; i <= n; i++) {
    await Bun.sleep(Number(process.env.FAKE_WF_STEP_MS ?? 20));
    const stop = controls.shift();
    if (stop) {
      const ok = mode === "workflow";
      emit({ type: "control_response", response: ok ? { subtype: "success", request_id: stop.request_id } : { subtype: "error", request_id: stop.request_id, error: "stop_task: not supported" } });
      if (ok) {
        end = "killed";
        // Like the real CLI, the run goes on a moment after the stop (the host's note about it can still arrive).
        await Bun.sleep(100);
        break;
      }
    }
    if (eof) break;
    const id = `ag${i}`;
    const phase = i < n ? "Review" : "Sum up";
    appendFileSync(`${dir}/journal.jsonl`, JSON.stringify({ type: "started", agentId: id, label: `agent ${i}`, phase }) + "\n");
    writeFileSync(`${dir}/agent-${id}.meta.json`, JSON.stringify({ agentType: "workflow-subagent", description: `agent ${i}`, workflowPhase: phase }));
    writeFileSync(`${dir}/agent-${id}.jsonl`, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { id: `m_${id}`, model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "text", text: `found ${i}` }], usage: { input_tokens: 10_000, output_tokens: 0 } } }) + "\n");
    appendFileSync(`${dir}/journal.jsonl`, JSON.stringify({ type: "result", agentId: id, result: `found ${i}` }) + "\n");
    emit({ type: "system", subtype: "task_progress", task_id: "wtask1", tool_use_id: "tu_wf", workflow_progress: [{ type: "workflow_phase", index: 1, title: "Review" }, { type: "workflow_phase", index: 2, title: "Sum up" }] });
  }
  emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  emit({ type: "system", subtype: "task_notification", task_id: "wtask1", tool_use_id: "tu_wf", status: end });
}

const pr = step?.prUrl ?? process.env.FAKE_PR ?? null;
if (process.env.FAKE_OUTPUT && process.env.CKANBAN_OUTPUT_DIR) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(`${process.env.CKANBAN_OUTPUT_DIR}/report.md`, process.env.FAKE_OUTPUT);
}

// Leaves a task running in the background past its result, like a long Bash call Claude backgrounded.
// FAKE_BG_MS is wall-clock time (Date.now), which keeps counting while the Mac sleeps, unlike the runner's timers
// (Rust's Instant pauses): a test that needs the task to outlast the runner's timers uses "never", a task that ends
// only when stopped or when input ends.
const bgMs = process.env.FAKE_BG_MS === "never" ? Infinity : Number(process.env.FAKE_BG_MS ?? 300);
// FAKE_BG=1 leaves one in any mode (e.g. noresult). A stop_task for it ends it as "stopped", with no new turn.
const background = mode === "background" || mode === "bgsilent" || process.env.FAKE_BG === "1";
if (background) emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg1", task_type: "local_bash", description: "Count timeouts" }] });

if (merge) while (inbox.length < merge && !eof) await Bun.sleep(10);
drain();
const steered = heard.slice(1);
const status = step?.status ?? plan?.status ?? (mode === "blocked" ? "blocked" : mode === "questions" ? "questions" : "done");
const text = mode === "noresult"
  ? "All done, no result line."
  : `${step?.text ?? "Work complete."}${steered.length ? `\nSteered: ${steered.join(" | ")}` : ""}${decisions.length ? `\nAsks: ${decisions.join(" ")}` : ""}${process.env.FAKE_EXTRA ?? ""}${plan?.text ? `\n${plan.text}` : ""}\nCKANBAN_RESULT: ${JSON.stringify({ status, prUrl: pr, ...(process.env.FAKE_PRS ? { prUrls: process.env.FAKE_PRS.split(",") } : {}), ...(process.env.FAKE_QUIET ? { quiet: true } : {}), ...(process.env.FAKE_VERDICT ? { verdict: process.env.FAKE_VERDICT } : {}), ...(step?.verdict ? { verdict: step.verdict } : {}), ...(step?.tryIt !== undefined ? { tryIt: step.tryIt } : {}), ...(step?.shape ? { shape: step.shape } : {}), ...(step?.ideas ? { ideas: step.ideas } : {}), ...(step?.way ? { way: step.way } : {}), ...(step?.closeOnMerge !== undefined ? { closeOnMerge: step.closeOnMerge } : {}), ...(step?.quiet ? { quiet: true } : {}), ...(step?.acted ? { acted: step.acted } : {}), summary: step?.summary ?? `fake ${status}` })}`;
for (const chunk of ["Work ", "complete."]) {
  if (process.env.FAKE_STREAM_DELAY) await Bun.sleep(Number(process.env.FAKE_STREAM_DELAY));
  emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: chunk } } });
}
// FAKE_CTX: the message carries usage whose context (input + cache read + cache write) is FAKE_CTX tokens.
const ctx = Number(process.env.FAKE_CTX ?? 0);
const usage = ctx ? { usage: { input_tokens: 10, cache_read_input_tokens: ctx - 15, cache_creation_input_tokens: 5, output_tokens: 7 } } : {};
emit({ type: "assistant", message: { ...(ctx ? { id: `msg_${sessionId}_${Date.now()}`, model: "claude-opus-5-5" } : {}), content: [{ type: "text", text }], ...usage } });
// A subagent's message (its own small context) comes last: the session's size must not take it.
if (ctx) emit({ type: "assistant", parent_tool_use_id: "tu_task", message: { id: `msg_sub_${Date.now()}`, model: "claude-opus-5-5", content: [{ type: "text", text: "sub" }], usage: { input_tokens: 3, cache_read_input_tokens: 500, output_tokens: 1 } } });
// FAKE_TOTAL_COST: the session's running total its result reports (default 0.01), like a resumed session's.
emit({ type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: Number(process.env.FAKE_TOTAL_COST ?? 0.01), duration_ms: 100, session_id: sessionId });

// The real CLI kills background tasks at end of input; otherwise it starts a turn when one finishes
// (bgsilent: it doesn't, so the board has to end input itself).
if (background) {
  const t0 = Date.now();
  let stopped = false;
  while (Date.now() - t0 < bgMs) {
    // A stop written just before input ended still counts.
    const stop = controls.findIndex((c) => c.request?.subtype === "stop_task" && c.request?.task_id === "bg1");
    if (stop >= 0) {
      emit({ type: "control_response", response: { subtype: "success", request_id: controls.splice(stop, 1)[0].request_id } });
      stopped = true;
      break;
    }
    if (eof) break;
    await Bun.sleep(10);
  }
  const status = stopped ? "stopped" : eof ? "killed" : "completed";
  emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  emit({ type: "system", subtype: "task_notification", task_id: "bg1", status });
  if (!eof && !stopped && mode === "background") {
    emit({ type: "system", subtype: "init", session_id: sessionId, cwd: process.cwd(), ...initSkills });
    const reply = `Background result: ${status}\nCKANBAN_RESULT: ${JSON.stringify({ status: "done", prUrl: pr, summary: "bg done" })}`;
    emit({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
    emit({ type: "result", subtype: "success", is_error: false, result: reply, session_id: sessionId });
  }
}

// Messages that arrive after the turn ended get a turn of their own.
while (streamIn) {
  let next = await nextMessage();
  if (next === null) break;
  if (merge) {
    const texts = [next, ...inbox.splice(0)];
    takeMerged(texts);
    next = texts.join(" + ");
  } else take(next);
  plan = planFor(next);
  planTools();
  const reply = `Reply: ${next}${plan?.text ? `\n${plan.text}` : ""}\nCKANBAN_RESULT: ${JSON.stringify({ status: plan?.status ?? "done", prUrl: pr, summary: `reply ${next}` })}`;
  emit({ type: "assistant", message: { content: [{ type: "text", text: reply }] } });
  emit({ type: "result", subtype: "success", is_error: false, result: reply, session_id: sessionId });
}
