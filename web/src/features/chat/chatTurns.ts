// How the chat groups messages into turns and where time dividers go (kept DOM-free so tests can import it).

/** A new avatar and name line after this long a pause, even when the same speaker goes on. */
export const GROUP_GAP_MS = 10 * 60_000;
/** A "Today 14:05" divider after this long a pause (and at every day change). */
export const DIVIDER_GAP_MS = 60 * 60_000;

/** One row of the timeline: who said it ("claude", "user", "board", "peer:<ticket>"...), when, and whether it is a reply Claude wrote. */
export interface TurnItem { speaker: string; at: string; reply?: boolean }

/**
 * start: the first row of a turn (shows the avatar and name line). lastReply: the turn's last reply (its actions row
 * stays visible on a phone). divider: the label of a time divider shown before the row, or null.
 */
export interface TurnLayout { start: boolean; lastReply: boolean; divider: string | null }

const ms = (iso: string) => (iso ? Date.parse(iso) : NaN);
const dayKey = (t: number) => new Date(t).toDateString();

export function layoutTurns(items: TurnItem[], now = Date.now()): TurnLayout[] {
  const out: TurnLayout[] = [];
  let lastReply = -1;
  items.forEach((it, i) => {
    const prev = items[i - 1];
    const t = ms(it.at), p = prev ? ms(prev.at) : NaN;
    const gap = Number.isFinite(t) && Number.isFinite(p) ? t - p : 0;
    const dayChange = Number.isFinite(t) && (!prev || (Number.isFinite(p) && dayKey(t) !== dayKey(p)));
    const divider = Number.isFinite(t) && (dayChange && !!prev || gap >= DIVIDER_GAP_MS) ? dividerLabel(it.at, now) : null;
    const start = !prev || prev.speaker !== it.speaker || gap >= GROUP_GAP_MS || !!divider;
    if (start) lastReply = -1;
    out.push({ start, lastReply: false, divider });
    if (it.reply) {
      if (lastReply >= 0) out[lastReply].lastReply = false;
      out[i].lastReply = true;
      lastReply = i;
    }
  });
  return out;
}

/** "Today 14:05", "Yesterday 09:12", else "Sun 20 Oct, 21:00" (in the browser's language). */
export function dividerLabel(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (dayKey(d.getTime()) === dayKey(now)) return `Today ${time}`;
  if (dayKey(d.getTime()) === dayKey(now - 86_400_000)) return `Yesterday ${time}`;
  return d.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** The steps line under a reply: running "Step 4 · Reading api.ts", done "Did 6 steps"; failed: how many errored.
 *  activity: the run's live description of the step it is on ("Running gh"); while running it replaces the plain name. */
/** File tools whose step label is "<Tool>: <path>" (src/runs/subagents.ts toolLabel). */
const FILE_STEP = /^(Read|Write|Edit|MultiEdit|NotebookEdit): ((?:~|\/)\S*\/([^/\s]+))$/;

/** A step label for one line: a file tool's full path becomes its file name ("Read: /a/b/c.png" is "Read: c.png"). */
export const shortStep = (label: string) => label.replace(FILE_STEP, "$1: $3");

/** Built-in tools as plain verbs; the raw label stays in the expanded step list. */
const PLAIN_TOOL: Record<string, string | ((arg: string) => string)> = {
  Read: (f) => `Read ${f}`, Edit: (f) => `Edited ${f}`, MultiEdit: (f) => `Edited ${f}`, NotebookEdit: (f) => `Edited ${f}`, Write: (f) => `Wrote ${f}`,
  Bash: "Ran a command", BashOutput: "Checked a command", KillShell: "Stopped a command", Monitor: "Watched a command",
  Grep: "Searched the files", Glob: "Looked for files", LS: "Listed files",
  WebFetch: "Opened a web page", WebSearch: (q) => `Searched the web for ${q}`,
  ToolSearch: "Got tools ready", Task: "Started a helper", Agent: "Started a helper", TodoWrite: "Updated its to-do list",
  Skill: "Used a skill", AskUserQuestion: "Asked you a question", ExitPlanMode: "Finished the plan", EnterPlanMode: "Started planning",
};

/** "mcp__linear-server__get_document" as "Linear", "get document" as "read document". */
const SERVICE: Record<string, string> = { ckanban: "Board", "claude-in-chrome": "Chrome" };
const VERB: Record<string, string> = {
  get: "read", read: "read", fetch: "read", view: "read", list: "list", search: "search", find: "search", query: "search",
  create: "create", add: "add", update: "update", edit: "update", set: "set", delete: "delete", remove: "delete", send: "send", post: "post",
};
function serviceName(raw: string): string {
  const s = raw.replace(/^claude_ai_/, "").replace(/[-_](server|mcp)$/i, "");
  return SERVICE[s] ?? (s.replace(/[-_]+/g, " ").replace(/^\w/, (c) => c.toUpperCase()) || "a tool");
}

/** A step label ("<Tool>: <arg>", src/runs/subagents.ts toolLabel) in plain words for the one-line summary:
 *  "Read: /a/b/api.ts" is "Read api.ts", "Bash: bun test" is "Ran a command", "mcp__linear-server__get_document: X" is "Linear: read document". */
export function plainStep(label: string): string {
  const m = /^([\w-]+)(?:: ([\s\S]*))?$/.exec(label);
  if (!m) return label;
  const [, tool, arg = ""] = m;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (mcp) {
    const [first, ...rest] = mcp[2].split(/[_-]+/);
    return `${serviceName(mcp[1])}: ${[VERB[first.toLowerCase()] ?? first, ...rest].join(" ").toLowerCase()}`;
  }
  const plain = PLAIN_TOOL[tool];
  if (!plain) return label;
  if (typeof plain === "string") return plain;
  return arg ? plain(/^(?:~|\/)/.test(arg) ? arg.replace(/\/+$/, "").split("/").pop()! : arg) : tool;
}

/** A shell command line's parts that do the work: split on && || ; |, without `cd` and leading VAR=value. */
function commandParts(cmd: string): string[] {
  return cmd.split(/&&|\|\||;|\|/).map((p) => p.trim().replace(/^(?:\w+=\S*\s+)+/, "")).filter((p) => p && !/^cd(?:\s|$)/.test(p));
}
const TEST_CMD = /^(?:(?:bun|npm|pnpm|yarn)(?: run)? test|npx (?:jest|vitest)|jest|vitest|pytest|go test|cargo test|\S*cargo test)\b/;
/** Commands that only look at files. */
const LOOKERS = new Set(["ls", "cat", "head", "tail", "less", "bat", "wc", "nl", "find", "grep", "rg", "ag", "tree", "stat", "file", "du", "pwd", "sed", "awk", "jq"]);

/** What a shell command does, in plain words: the tests, looking through files, editing (sed -i), else running a command. */
function plainCommand(cmd: string): string {
  const parts = commandParts(cmd);
  if (parts.some((p) => TEST_CMD.test(p))) return "Running the tests";
  const first = parts[0]?.split(/\s+/) ?? [];
  const word = (first[0] ?? "").split("/").pop()!;
  if (word === "sed" && first.some((a) => a.startsWith("-i"))) return "Editing files";
  if (LOOKERS.has(word)) return "Looking through files";
  return "Running a command";
}

/** MCP servers named for what the user sees ("Using the browser"), else the server's name in plain words. */
const PLAIN_SERVICE: Record<string, string> = { "claude-in-chrome": "the browser", ckanban: "the board", "plugin_playwright_playwright": "the browser", playwright: "the browser" };

/** Built-in tools as what Claude is doing right now ("Looking through files"); the step list keeps the real names. */
const PLAIN_ACTION: Record<string, string> = {
  Read: "Looking through files", Glob: "Looking through files", Grep: "Looking through files", LS: "Looking through files",
  Edit: "Editing files", MultiEdit: "Editing files", Write: "Editing files", NotebookEdit: "Editing files",
  WebSearch: "Searching the web", WebFetch: "Searching the web",
  BashOutput: "Checking on a command", Monitor: "Checking on a command", KillShell: "Stopping a command",
  Task: "Working with a helper", Agent: "Working with a helper", TodoWrite: "Updating its plan", ToolSearch: "Getting tools ready",
  Skill: "Using a skill", AskUserQuestion: "Asking you a question", EnterPlanMode: "Planning", ExitPlanMode: "Finishing the plan",
};

/**
 * The live line's action for a step label ("<Tool>: <arg>", src/runs/subagents.ts toolLabel), in plain words for
 * someone who doesn't know tool names: "Bash: ls" is "Looking through files", "mcp__claude-in-chrome__navigate: x" is
 * "Using the browser". Never a raw tool name; null for an empty label.
 */
export function plainAction(label: string): string | null {
  const m = /^([\w-]+)(?:: ([\s\S]*))?$/.exec(label.trim());
  if (!m) return label.trim() ? "Working" : null;
  const [, tool, arg = ""] = m;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (mcp) return `Using ${PLAIN_SERVICE[mcp[1]] ?? serviceName(mcp[1])}`;
  if (tool === "Bash") return arg ? plainCommand(arg) : "Running a command";
  return PLAIN_ACTION[tool] ?? "Working";
}

/**
 * The run's live line from the server (rust/board/crates/base/src/runs/activity.rs describe_tool: "Reading Card.tsx", "Running gh",
 * "claude-in-chrome: computer") in the same plain words; null when it isn't a step (a sentence Claude wrote, the
 * thinking marker), so the caller says "thinking". Starting, stopping and retry lines pass through as they are.
 */
export function plainActivity(activity: string | null | undefined): string | null {
  const a = activity?.trim();
  if (!a) return null;
  if (a === "Starting…" || a === "Stopping…" || a.startsWith("Can't reach Claude's API")) return a;
  if (a === "Running tests") return "Running the tests";
  if (a === "Searching the web") return a;
  if (/^(?:Editing|Writing) \S+$/.test(a)) return "Editing files";
  // "Reading example.com" is a web page (WebFetch's host); anything else read is a file.
  if (/^Reading \S+$/.test(a)) return /(?::\d+|\.(?:com|org|net|io|dev|app|ai|co|uk|my|gov|edu))$/.test(a) ? "Searching the web" : "Looking through files";
  if (/^(?:Searching for ".*"|Finding \S+)$/.test(a)) return "Looking through files";
  if (/^(?:Running \S+|Git: \S+|Bash: .*)$/.test(a)) return "Running a command";
  if (/^Delegating: /.test(a)) return "Working with a helper";
  if (a === "Updating the plan") return "Updating its plan";
  // An MCP tool: "<server>: <tool>" with underscores as spaces ("claude-in-chrome: computer", "claude ai Gmail: search
  // threads"). Lower case on both sides, so a sentence Claude wrote ("Plan: check it") doesn't count.
  const mcp = /^(claude ai \w[\w-]*|[a-z0-9][\w-]*): ([a-z0-9][a-z0-9 -]*)$/.exec(a);
  if (mcp) {
    const raw = mcp[1].replace(/ /g, "_");
    return `Using ${PLAIN_SERVICE[raw] ?? serviceName(raw)}`;
  }
  return null;
}

/** The steps line: done "Did 6 steps"; live on a step "Looking through files" with "step 3" beside it; live between
 *  steps (thinking) the plain action from the run's live line, else null (the caller says "Thinking").
 *  activity: the run's live line ("Running gh"), used when the step's own label says nothing plain. */
export function stepsSummary(items: { text: string; error?: true }[], live: "step" | "wait" | false, activity?: string | null): { text: string | null; step: string; failed: number } {
  const failed = items.filter((t) => t.error).length;
  const n = items.length;
  // Done: only the count; the steps themselves are in the list it opens to.
  if (!live) return { text: `Did ${n} step${n === 1 ? "" : "s"}`, step: "", failed };
  if (live === "wait") return { text: plainActivity(activity), step: `${n} step${n === 1 ? "" : "s"} so far`, failed };
  const own = plainAction(items.at(-1)?.text ?? "");
  return { text: own && own !== "Working" ? own : plainActivity(activity) ?? own ?? "Working", step: `step ${n}`, failed };
}

/**
 * One steps line per turn: every group of steps in a turn (start[i]: block i starts a turn) merges into one group,
 * placed after the turn's last block, so a reply reads text first and "Did 14 steps" once at its end. merge builds the
 * merged group from the turn's groups, in order. Other blocks keep their order.
 */
export function mergeTurnSteps<B extends { kind: string }>(blocks: readonly B[], start: readonly boolean[], merge: (groups: B[]) => B): B[] {
  const out: B[] = [];
  let groups: B[] = [];
  const flush = () => {
    if (groups.length) out.push(groups.length === 1 ? groups[0] : merge(groups));
    groups = [];
  };
  blocks.forEach((b, i) => {
    if (start[i]) flush();
    if (b.kind === "tools") groups.push(b);
    else out.push(b);
  });
  flush();
  return out;
}

/**
 * The newest block's index when it is the turn's steps line and a reply of Claude's is still arriving (streaming, or
 * finished but not loaded from the session yet), else -1. That reply is drawn under the saved conversation; once saved
 * it joins the turn before its steps line (mergeTurnSteps). Drawing the steps line (the typing bubble while Claude
 * works) under the arriving reply too keeps the bubble the newest row, so it doesn't jump when the saved copy loads.
 * Not when something else sits between them (a message of the user's, a cut-off reply, a divider): the order stays.
 */
export function heldSteps(o: { kinds: readonly string[]; arriving: boolean; between: boolean; divider: boolean }): number {
  const last = o.kinds.length - 1;
  return last >= 0 && o.kinds[last] === "tools" && o.arriving && !o.between && !o.divider ? last : -1;
}

/** A message another ticket's Claude sent, as the board labels it (src/runs/session.ts fromTicketText): its sender and text. */
export function fromTicket(text: string): { ticketId: string; title: string; text: string } | null {
  const m = /^Message from ticket (t_[\w-]+) \("([\s\S]*?)"\): ([\s\S]*)$/.exec(text);
  return m ? { ticketId: m[1], title: m[2], text: m[3].trim() } : null;
}

/** A later item of an automation's thread, as the board labels it (src/runs/session.ts fromAutomationText). */
export function fromAutomation(text: string): { name: string; text: string } | null {
  const m = /^Message from automation \("([^"\r\n]*)"\): ([\s\S]*)$/.exec(text);
  return m ? { name: m[1], text: m[2].trim() } : null;
}

/**
 * Where items kept beside the conversation (board notes, step results, help cards, status notes, step messages) go:
 * index i = before block i (blocks.length = after them all), each before the first block that came after it, in order.
 * Nothing is placed until the timeline is ready (the conversation and the step messages have loaded): placed earlier,
 * they all land under the loading line and jump up once the messages arrive. Items older than a partial page
 * (start > 0) wait for "Load earlier".
 */
export function placeByTime<T extends { at: string }>(items: readonly T[], blockAts: readonly string[], page: { start: number } | null, ready: boolean): Map<number, T[]> {
  const out = new Map<number, T[]>();
  if (!ready || !page) return out;
  for (const it of items) {
    if (page.start > 0 && blockAts.length && it.at < blockAts[0]) continue;
    let i = blockAts.findIndex((a) => a > it.at);
    if (i < 0) i = blockAts.length;
    out.set(i, [...(out.get(i) ?? []), it]);
  }
  return out;
}

/**
 * Cards placed by time (placeByTime) that belong to a chat handed off to another AI: the ones placed just before a
 * hand-off block came from the folded chat (they are older than the hand-off and newer than the block before it), so
 * they go inside that block (`folded`, keyed by the block's index) instead of loose in the main view (`main`).
 * folds: the indexes of the hand-off blocks.
 */
export function splitFolded<T>(placed: ReadonlyMap<number, T[]>, folds: ReadonlySet<number>): { main: Map<number, T[]>; folded: Map<number, T[]> } {
  const main = new Map<number, T[]>();
  const folded = new Map<number, T[]>();
  for (const [i, items] of placed) (folds.has(i) ? folded : main).set(i, items);
  return { main, folded };
}

const flat = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Which conversation messages went through Telegram (src/board/board.ts chatFromTelegram, helper/tgreply.ts):
 * inbound: the user's messages that came from there (the first matching text at or after it was sent); outbound: the
 * ticket's replies sent back there (the last reply starting with that text, from before it was sent).
 */
export function telegramMarks(
  entries: readonly { uuid: string; at: string; role: string; kind: string; text: string; peer?: unknown }[],
  ins: readonly { at: string; text: string }[] = [], outs: readonly { at: string; text: string }[] = [],
): { in: Set<string>; out: Set<string> } {
  const inbound = new Set<string>();
  const outbound = new Set<string>();
  for (const m of ins) {
    const from = new Date(Date.parse(m.at) - 60_000).toISOString();
    const want = flat(m.text);
    const e = entries.find((x) => x.role === "user" && x.kind === "text" && !x.peer && x.at >= from && !inbound.has(x.uuid) && flat(x.text) === want);
    if (e) inbound.add(e.uuid);
  }
  for (const o of outs) {
    const head = flat(o.text).slice(0, 80);
    if (!head) continue;
    const e = entries.findLast((x) => x.role === "assistant" && x.kind === "text" && x.at <= o.at && flat(x.text).startsWith(head));
    if (e) outbound.add(e.uuid);
  }
  return { in: inbound, out: outbound };
}

/** How long after it left the queue (else after its mark) an outside message may reach the conversation. */
export const OUTSIDE_WAIT_MS = 30 * 60_000;
/** The mark is written a few ms before its message: a mark this much older than the loaded page still counts. */
const OUTSIDE_SLACK_MS = 5_000;

/** One outside-session mark (ticket.outsideIn): qid is its queued message, out when that left the queue. */
export type OutsideMark = { at: string; text: string; host: string; qid?: string; out?: string };

/**
 * The user-role messages a Claude session outside the board sent (ticket.outsideIn, rust runloop/routes.rs chat): each
 * mark takes the first not yet taken message with its text written at or after it (the board writes the mark before
 * the message, so a user's same text sent just before is never taken) and within OUTSIDE_WAIT_MS of the moment its
 * queued message left the queue (`out`, else the mark's time), and gets `peer.outside` (its host's name) so the chat
 * shows it on the left. held: ids of messages still in ticket.queued (waiting or left unsent by Stop): their marks
 * take nothing, since the message isn't in the conversation yet. loadedFrom: the oldest loaded message's time when
 * earlier ones aren't loaded; a mark more than OUTSIDE_SLACK_MS older is skipped (its message may be on a page not
 * loaded yet). Same array when nothing matches. A steer's appended <ckanban-context> is left out of the match.
 */
export function labelOutside<E extends { uuid: string; at: string; role: string; kind: string; text: string; peer?: { dir: "in" | "out"; ticketId: string | null; outside?: string } }>(
  entries: E[], marks: readonly OutsideMark[] = [], loadedFrom?: string, held?: ReadonlySet<string>,
): E[] {
  if (!marks.length) return entries;
  const hosts = new Map<string, string>();
  const from = loadedFrom ? new Date(Date.parse(loadedFrom) - OUTSIDE_SLACK_MS).toISOString() : undefined;
  for (const m of marks) {
    if (from && m.at < from) continue;
    if (m.qid && held?.has(m.qid)) continue;
    const to = new Date(Date.parse(m.out && m.out > m.at ? m.out : m.at) + OUTSIDE_WAIT_MS).toISOString();
    const want = flat(m.text);
    const e = entries.find((x) => x.role === "user" && x.kind === "text" && !x.peer && x.at >= m.at && x.at <= to && !hosts.has(x.uuid)
      && (m.text.length < 2000 ? flat(x.text.split("<ckanban-context")[0]) === want : flat(x.text).startsWith(want)));
    if (e) hosts.set(e.uuid, m.host || "Claude");
  }
  return hosts.size ? entries.map((e) => hosts.has(e.uuid) ? { ...e, peer: { dir: "in" as const, ticketId: null, outside: hosts.get(e.uuid) } } : e) : entries;
}

/**
 * A key that changes only when what labelOutside reads changes: the marks' times and queued ids, and which of those
 * ids are still held in the queue. ticket.outsideIn is a new array on every ticket update, so the chat memoizes on this.
 */
export function outsideKey(marks: readonly OutsideMark[] | undefined, queued: readonly { id: string }[] | undefined): string {
  if (!marks?.length) return "";
  const ids = new Set((queued ?? []).map((q) => q.id));
  return marks.map((m) => `${m.at}|${m.out ?? ""}|${m.qid && ids.has(m.qid) ? "h" : ""}|${m.text.length}`).join(",");
}

/** A board wake's grey line: "1 update from a tool ticket" (src/runs/prompts.ts wakeSummary) is "Update from 1 task", others "Board update: …". */
export function wakeLabel(wake: string): string {
  const m = /^(\d+) updates? from (?:a |)(?:tool )?tickets?(?: in this group)?$/.exec(wake);
  if (m) return m[1] === "1" ? "Update from 1 task" : `Updates from ${m[1]} tasks`;
  if (/^every tool ticket finished$|^every ticket in this group finished$/.test(wake)) return "Every task finished";
  return `Board update: ${wake}`;
}
