import type { SessionEntry } from "../../lib/api/types/chat";

/** tools: a run of tool calls folded into one line; agents: a run of subagent rows. card: only the cards of `e` (a form,
 *  a ticket card...), drawn after the last reply of the turn (chatTimeline). */
export type Block = { kind: "entry"; e: SessionEntry; index: number; card?: true } | { kind: "tools"; items: SessionEntry[] } | { kind: "agents"; items: SessionEntry[] }
  | { kind: "workflows"; items: SessionEntry[] };

// How the chat groups messages into turns and where time dividers go (kept DOM-free so tests can import it).

/** A new avatar and name line after this long a pause, even when the same speaker goes on. */
export const GROUP_GAP_MS = 10 * 60_000;
/** A "Today 14:05" divider after this long a pause (and at every day change). */
export const DIVIDER_GAP_MS = 60 * 60_000;

/** One row of the timeline: who said it ("claude", "user", "board", "peer:<ticket>"...), when, and whether it is a reply Claude wrote.
 *  from: when a row that holds several things began (`at`: its last one); the pause before it and its divider go by that. */
export interface TurnItem { speaker: string; at: string; from?: string; reply?: boolean; face?: string | null; history?: boolean }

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
    const from = it.from ?? it.at;
    const t = ms(from), p = prev ? ms(prev.at) : NaN;
    const gap = Number.isFinite(t) && Number.isFinite(p) ? t - p : 0;
    const dayChange = Number.isFinite(t) && (!prev || (Number.isFinite(p) && dayKey(t) !== dayKey(p)));
    const divider = Number.isFinite(t) && (dayChange && !!prev || gap >= DIVIDER_GAP_MS) ? dividerLabel(from, now) : null;
    const start = !prev || prev.speaker !== it.speaker || prev.face !== it.face || prev.history !== it.history || gap >= GROUP_GAP_MS || !!divider;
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
  ToolSearch: "Got tools ready", Task: "Started an extra agent", Agent: "Started an extra agent", TodoWrite: "Updated its to-do list",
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
  Task: "Working with an extra agent", Agent: "Working with an extra agent", TodoWrite: "Updating its plan", ToolSearch: "Getting tools ready",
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
  if (/^Delegating: /.test(a)) return "Working with an extra agent";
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
export function stepsSummary(items: { text: string; error?: true }[], live: "step" | "wait" | false, activity?: string | null, before = 0, messages = 0): { text: string | null; step: string; failed: number } {
  const failed = items.filter((t) => t.error).length;
  const n = before + items.length;
  // Done: only the count; the steps themselves are in the list it opens to.
  if (!live) return { text: [(n || !messages) && `Did ${n} step${n === 1 ? "" : "s"}`, messages && `${messages} message${messages === 1 ? "" : "s"}`].filter(Boolean).join(" · "), step: "", failed };
  if (live === "wait") return { text: plainActivity(activity), step: `${n} step${n === 1 ? "" : "s"} so far`, failed };
  const own = plainAction(items.at(-1)?.text ?? "");
  return { text: own && own !== "Working" ? own : plainActivity(activity) ?? own ?? "Working", step: `step ${n}`, failed };
}

/** Both chats lay out one loaded page. Each step group stays where it happened, between the replies of its turn
 * (steps with no message between them make one group); agent rows go to the end of their turn, before the turn's
 * last step group when nothing came after it (the live line while it works). Cards (`card`) go after the agent rows, in
 * the order they came: the chat follows its end, so a reply under a card pushes it out of view. They wait past a pause
 * (a new face and name, the same speaker); only another speaker ends their turn. blank: a block that draws nothing, so
 * the turn's face and name go to the next one. */
export function chatTimeline<B extends Block>(source: B[], who: (b: B) => string, isReply: (b: B) => boolean,
  streaming: boolean, history?: (b: B) => boolean, blank?: (b: B) => boolean) {
  const said = source.map(b => {
    const e = b.kind === "entry" ? b.e : b.items.at(-1)!;
    return { speaker: who(b), face: e.chatFace ?? null, history: history?.(b), at: e.at };
  });
  const turns = layoutTurns(said);
  const goesOn = (i: number) => i < said.length && said[i].speaker === said[i - 1].speaker && said[i].face === said[i - 1].face && said[i].history === said[i - 1].history;
  const blocks: B[] = [];
  const layout: TurnLayout[] = [];
  let deferredAt = source.length;
  let cards: B[] = [];
  // The time divider of a part that held only cards, which moved on.
  let lost: string | null = null;
  for (let i = 0; i < source.length;) {
    const first = turns[i];
    const start = blocks.length;
    // The step group still open: no message came after it yet.
    let steps: B | undefined;
    const agents: B[] = [];
    do {
      const b = source[i++];
      if (b.kind === "tools") {
        if (steps?.kind === "tools") {
          for (const item of b.items) steps.items.push(item);
        } else {
          steps = { ...b, items: [...b.items] };
          blocks.push(steps);
        }
      } else if (b.kind === "agents") agents.push(b);
      else if (b.kind === "entry" && b.card) cards.push(b);
      else {
        blocks.push(b);
        steps = undefined;
      }
    } while (i < source.length && !turns[i].start);
    // The turn's last step group, with nothing after it, stays last (the live steps line while it works).
    const tail = steps && blocks.at(-1) === steps ? blocks.pop() : undefined;
    if (streaming && i === source.length) deferredAt = blocks.length;
    for (const agent of agents) blocks.push(agent);
    if (!goesOn(i)) {
      for (const card of cards) blocks.push(card);
      cards = [];
    }
    if (tail) blocks.push(tail);
    const divider: string | null = first.divider ?? lost;
    lost = blocks.length === start ? divider : null;
    let named = start;
    while (named < blocks.length && blank?.(blocks[named])) named++;
    if (named === blocks.length) named = start;
    let lastReply = -1;
    for (let j = start; j < blocks.length; j++) {
      const b = blocks[j];
      layout.push({ start: j === named, divider: j === start ? divider : null, lastReply: false });
      if (isReply(b) && !(b.kind === "entry" && b.card)) lastReply = j;
    }
    if (lastReply >= 0) layout[lastReply].lastReply = !(streaming && i === source.length);
  }
  // An incoming reply precedes both agent rows and the steps summary.
  const liveStarts = !!layout[deferredAt]?.start;
  if (liveStarts) layout[deferredAt].start = false;
  return { blocks, layout, deferredAt, liveStarts };
}

/**
 * A huddle's messages in a row are one box: the block that draws it has all their entries, the blocks that join it an
 * empty list. gap: something else shows right before block i; drawn: block i shows anything at all.
 */
export function huddleRuns(blocks: readonly Block[], gap: (i: number) => boolean, drawn: (b: Block) => boolean): Map<Block, SessionEntry[]> {
  const out = new Map<Block, SessionEntry[]>();
  let run: SessionEntry[] | null = null;
  blocks.forEach((b, i) => {
    if (gap(i)) run = null;
    if (!drawn(b)) return;
    if (b.kind !== "entry" || !b.e.huddleId) { run = null; return; }
    if (run?.[0].huddleId === b.e.huddleId) {
      run.push(b.e);
      out.set(b, []);
    } else out.set(b, run = [b.e]);
  });
  return out;
}

/** A background task's text for the chat's background bar: its first line, and whether it is a shell command (shown in
 *  monospace). Claude names a task by its description ("Count timeouts") or by the command it runs. */
export function taskLine(description: string): { text: string; command: boolean } {
  const text = description.trim().split("\n")[0].trim();
  if (!text) return { text: "Background task", command: false };
  const command = /&&|\|\||[|;<>]|\$\(|`|^(?:\.{0,2}\/|~\/)/.test(text)
    || /^(?:cd|bun|bunx|cargo|npm|npx|pnpm|yarn|node|deno|git|gh|make|python3?|pip|uv|go|rustc|docker|curl|wget|sleep|ls|cat|grep|rg|find|tail|scripts\/\S+)(?:\s|$)/.test(text);
  return { text, command };
}

/** The run ended its turn and waits for its background tasks (the board's live line says "Waiting for…"), as opposed
 *  to answering a message while they run: only then does the bar stand in for the working row. */
export function waitingIdle(tasks: readonly unknown[] | null | undefined, activity: string | null | undefined): boolean {
  return !!tasks?.length && !!activity?.startsWith("Waiting for ");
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
  if (wake === "the meeting is over") return "The meeting is over";
  return `Board update: ${wake}`;
}
