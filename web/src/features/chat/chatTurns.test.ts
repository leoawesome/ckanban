import { expect, test } from "bun:test";
import { dividerLabel, labelOutside, layoutTurns, outsideKey, chatTimeline, type Block, placeByTime, plainActivity, splitFolded, plainAction, plainStep, shortStep, stepsSummary, taskLine, waitingIdle, wakeLabel } from "./chatTurns";

const at = (min: number) => new Date(Date.UTC(2026, 9, 25, 6, 0) + min * 60_000).toISOString();
const NOW = Date.UTC(2026, 9, 25, 8, 0);

test("layoutTurns: a new turn on speaker change, after a board note and after a 10 minute pause", () => {
  const l = layoutTurns([
    { speaker: "user", at: at(0) },
    { speaker: "claude", at: at(1), reply: true },
    { speaker: "claude", at: at(2) },
    { speaker: "claude", at: at(3), reply: true },
    { speaker: "board", at: at(4) },
    { speaker: "claude", at: at(5), reply: true },
    { speaker: "peer:t_1", at: at(6) },
    { speaker: "claude", at: at(7), reply: true },
    { speaker: "claude", at: at(20), reply: true },
  ], NOW);
  expect(l.map((x) => x.start)).toEqual([true, true, false, false, true, true, true, true, true]);
  // Only the turn's last reply keeps its actions on a phone.
  expect(l.map((x) => x.lastReply)).toEqual([false, false, false, true, false, true, false, true, true]);
});

test("layoutTurns: a time divider after an hour's pause or a day change, which also starts a new turn", () => {
  const l = layoutTurns([
    { speaker: "claude", at: at(0) },
    { speaker: "claude", at: at(30) },
    { speaker: "claude", at: at(95) },
    { speaker: "claude", at: "" },
  ], NOW);
  expect(l.map((x) => !!x.divider)).toEqual([false, false, true, false]);
  expect(l[2].start).toBe(true);
  expect(l[3].start).toBe(false);
  const days = layoutTurns([{ speaker: "user", at: "2026-10-24T22:00:00" }, { speaker: "user", at: "2026-10-25T00:10:00" }], NOW);
  expect(days[1].divider).toMatch(/^(Today|Yesterday|\w)/);
  expect(days[1].start).toBe(true);
});

test("layoutTurns: a row that began earlier is measured from its start, and what follows it from its end", () => {
  const l = layoutTurns([
    { speaker: "claude", at: at(0) },
    { speaker: "claude", from: at(5), at: at(100) },
    { speaker: "claude", from: at(110), at: at(300) },
    { speaker: "claude", from: at(400), at: at(410) },
  ], NOW);
  expect(l.map((x) => x.divider)).toEqual([null, null, null, dividerLabel(at(400), NOW)]);
});

test("dividerLabel: Today and Yesterday, else the date", () => {
  const now = new Date(2026, 9, 25, 15, 0).getTime();
  expect(dividerLabel(new Date(2026, 9, 25, 14, 5).toISOString(), now)).toStartWith("Today ");
  expect(dividerLabel(new Date(2026, 9, 24, 9, 12).toISOString(), now)).toStartWith("Yesterday ");
  expect(dividerLabel(new Date(2026, 9, 20, 21, 0).toISOString(), now)).not.toMatch(/Today|Yesterday/);
});

test("stepsSummary: live on a step, live between steps, done and failed", () => {
  const items = [{ text: "Read: a.ts" }, { text: "Bash: bun test", error: true as const }, { text: "Edit: b.ts" }];
  expect(stepsSummary(items, "step")).toEqual({ text: "Editing files", step: "step 3", failed: 1 });
  expect(stepsSummary(items, false)).toEqual({ text: "Did 3 steps", step: "", failed: 1 });
  expect(stepsSummary([{ text: "Read: a.ts" }], false).text).toBe("Did 1 step");
  // Between steps: the run's live line in plain words, else null (the caller says "<name> is thinking…").
  expect(stepsSummary(items, "wait", "Running gh")).toEqual({ text: "Running a command", step: "3 steps so far", failed: 1 });
  expect(stepsSummary(items, "wait", "Claude is thinking…").text).toBeNull();
});

test("stepsSummary: the step's own label wins; the live activity fills in when the label says nothing plain", () => {
  const items = [{ text: "Bash: gh workflow run release.yml" }, { text: "Bash: gh run view 4128 --log" }];
  expect(stepsSummary(items, "step", "Running gh").text).toBe("Running a command");
  expect(stepsSummary([{ text: "SomethingNew: x" }], "step", "Reading api.ts").text).toBe("Looking through files");
  expect(stepsSummary([{ text: "SomethingNew: x" }], "step", null).text).toBe("Working");
  // Done: only the count (the steps are in the list it opens to), never the live activity.
  expect(stepsSummary(items, false, "Running gh").text).toBe("Did 2 steps");
});

test("plainAction: plain words for the live line, never a tool name", () => {
  const cases: [string, string][] = [
    ["Bash: ls -la web/src", "Looking through files"],
    ["Read: /a/b/c.ts", "Looking through files"],
    ["Glob: **/*.tsx", "Looking through files"],
    ["Grep: Replying", "Looking through files"],
    ["Edit: /a/b.ts", "Editing files"],
    ["Write: /a/out.md", "Editing files"],
    ["Bash: bun run test --related", "Running the tests"],
    ["Bash: cd rust && ~/.cargo/bin/cargo test", "Running the tests"],
    ["Bash: CI=1 bun test web/src", "Running the tests"],
    ["Bash: sed -i '' s/a/b/ x.ts", "Editing files"],
    ["Bash: cd /x && sed -n 1,20p a.ts", "Looking through files"],
    ["Bash: git push origin HEAD:main", "Running a command"],
    ["Bash: gh pr list", "Running a command"],
    ["mcp__claude-in-chrome__computer: screenshot", "Using the browser"],
    ["mcp__claude-in-chrome__navigate", "Using the browser"],
    ["WebSearch: bun release notes", "Searching the web"],
    ["WebFetch: https://x.dev", "Searching the web"],
    ["mcp__linear-server__get_document: abc", "Using Linear"],
    ["mcp__claude_ai_Gmail__search_threads: q", "Using Gmail"],
    ["mcp__ckanban__ask_questions", "Using the board"],
  ];
  for (const [label, want] of cases) expect(plainAction(label)).toBe(want);
  expect(plainAction("")).toBeNull();
});

test("plainActivity: the server's live line in the same plain words; sentences and the thinking marker are null", () => {
  const cases: [string, string | null][] = [
    ["Running ls", "Running a command"],
    ["Running tests", "Running the tests"],
    ["Reading Card.tsx", "Looking through files"],
    ["Reading github.com", "Searching the web"],
    ["Searching for \"Replying\"", "Looking through files"],
    ["Finding **/*.ts", "Looking through files"],
    ["Editing Chat.tsx", "Editing files"],
    ["Writing out.md", "Editing files"],
    ["Git: push", "Running a command"],
    ["claude-in-chrome: browser batch", "Using the browser"],
    ["linear-server: get document", "Using Linear"],
    ["claude ai Gmail: search threads", "Using Gmail"],
    ["Searching the web", "Searching the web"],
    ["Stopping…", "Stopping…"],
    ["Claude is thinking…", null],
    ["Plan: check the files first", null],
    ["I'm looking at the chat code and the live board.", null],
  ];
  for (const [line, want] of cases) expect(plainActivity(line)).toBe(want);
  // The live line never shows a raw tool name.
  for (const t of ["Running ls", "claude-in-chrome: computer"]) expect(plainActivity(t)).not.toMatch(/\bls\b|claude-in-chrome/);
});

test("chatTimeline keeps each step group in place between the replies of its turn", () => {
  const entry = (text: string, role = "assistant") => ({ text, role, at: "2026-12-20T10:00:00Z" });
  const source = [
    { kind: "entry", e: entry("u1", "user") },
    { kind: "tools", items: [entry("a"), entry("b")] },
    { kind: "entry", e: entry("r1") },
    { kind: "tools", items: [entry("c")] },
    { kind: "entry", e: entry("r2") },
    { kind: "entry", e: entry("u2", "user") },
    { kind: "tools", items: [entry("d")] },
  ] as Block[];
  const who = (b: Block) => b.kind === "entry" ? b.e.role : "assistant";
  const isReply = (b: Block) => b.kind === "entry" && b.e.role === "assistant";
  const shown = (bs: Block[]) => bs.map(b => b.kind === "entry" ? b.e.text : b.kind === "tools" ? b.items.map(e => e.text) : b.kind);
  const { blocks, layout } = chatTimeline(source, who, isReply, false);
  expect(shown(blocks)).toEqual(["u1", ["a", "b"], "r1", ["c"], "r2", "u2", ["d"]]);
  expect(layout.map(l => l.lastReply)).toEqual([false, false, false, false, true, false, false]);
  expect(layout.map(l => l.start)).toEqual([true, true, false, false, false, true, true]);
});

test("chatTimeline: steps with no message between them stay one line; agent rows end the turn", () => {
  const entry = (text: string, role = "assistant") => ({ text, role, at: "2026-12-20T10:00:00Z" });
  const who = (b: Block) => b.kind === "entry" ? b.e.role : "assistant";
  const isReply = (b: Block) => b.kind === "entry" && b.e.role === "assistant";
  const shown = (bs: Block[]) => bs.map(b => b.kind === "entry" ? b.e.text : b.kind === "tools" ? b.items.map(e => e.text) : b.kind);
  const source = [
    { kind: "entry", e: entry("u1", "user") },
    { kind: "tools", items: [entry("a")] },
    { kind: "agents", items: [entry("x")] },
    { kind: "tools", items: [entry("b")] },
    { kind: "entry", e: entry("r1") },
  ] as Block[];
  expect(shown(chatTimeline(source, who, isReply, false).blocks)).toEqual(["u1", ["a", "b"], "r1", "agents"]);
  // Still working: the newest step group (the live line) and the agent rows come after the reply being written.
  const live = [...source, { kind: "tools", items: [entry("c")] }] as Block[];
  const t = chatTimeline(live, who, isReply, true);
  expect(shown(t.blocks)).toEqual(["u1", ["a", "b"], "r1", "agents", ["c"]]);
  expect(t.deferredAt).toBe(3);
  expect(t.layout[2].lastReply).toBe(false);
});

test("chatTimeline: cards go after the last reply of the turn, past a pause, never past another speaker", () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 24, 8, min)).toISOString();
  const row = (text: string, min: number, role = "assistant") => ({ kind: "entry", e: { text, role, at: at(min) } });
  const card = (text: string, min: number) => ({ ...row(text, min), card: true });
  const steps = (text: string, min: number) => ({ kind: "tools", items: [{ text, role: "assistant", at: at(min) }] });
  const who = (b: Block) => b.kind === "entry" ? b.e.role : "assistant";
  const isReply = (b: Block) => b.kind === "entry" && b.e.role === "assistant";
  const line = (list: object[], streaming = false) => {
    const t = chatTimeline(list as Block[], who, isReply, streaming);
    return { ...t, names: t.blocks.map((b) => b.kind === "entry" ? b.e.text : b.kind === "tools" ? b.items[0].text : "") };
  };
  const u = row("u", 0, "user");
  expect(line([u, card("form", 1), row("r", 2), row("note", 3, "board"), row("r2", 4)]).names).toEqual(["u", "r", "form", "note", "r2"]);
  // 20 minutes later the same speaker goes on: a new face and name, and the card is under that reply.
  const paused = line([u, row("r", 1), card("form", 2), row("later", 22)]);
  expect(paused.names).toEqual(["u", "r", "later", "form"]);
  expect(paused.layout.map((l) => l.start)).toEqual([true, true, true, false]);
  expect(paused.layout.map((l) => l.lastReply)).toEqual([false, true, true, false]);
  // Nothing but the card before the pause: its time divider isn't lost.
  expect(line([row("u", 0, "user"), card("form", 90), row("later", 110)]).layout[1].divider).toBeTruthy();
  // Still working: the live steps line stays last; the reply being written comes before the card.
  const live = line([u, row("r", 1), card("form", 2), steps("s", 3)], true);
  expect([live.names, live.deferredAt]).toEqual([["u", "r", "form", "s"], 2]);
});

test("shortStep: a file tool's path becomes its file name; other steps stay as they are", () => {
  expect(shortStep("Read: /Users/leo/.claude-kanban/attachments/a8418c183597423b947f9bfe86c6a56c.png")).toBe("Read: a8418c183597423b947f9bfe86c6a56c.png");
  expect(shortStep("Edit: ~/dev/app/src/api.ts")).toBe("Edit: api.ts");
  expect(shortStep("Write: /tmp/out.md")).toBe("Write: out.md");
  expect(shortStep("Bash: ls /Users/leo/dev")).toBe("Bash: ls /Users/leo/dev");
  expect(shortStep("Grep: /api/attachments/")).toBe("Grep: /api/attachments/");
  expect(shortStep("Read: notes.md")).toBe("Read: notes.md");
  expect(stepsSummary([{ text: "Bash: ls" }, { text: "Read: /a/b/c.png" }], "step").text).toBe("Looking through files");
});

test("plainStep: tool names become plain verbs for the summary line", () => {
  expect(plainStep("mcp__linear-server__get_document: abc")).toBe("Linear: read document");
  expect(plainStep("mcp__ckanban__ask_questions")).toBe("Board: ask questions");
  expect(plainStep("mcp__claude-in-chrome__navigate: https://x")).toBe("Chrome: navigate");
  expect(plainStep("mcp__claude_ai_Gmail__search_threads: q")).toBe("Gmail: search threads");
  expect(plainStep("ToolSearch: select:mcp__ckanban__ask_questions")).toBe("Got tools ready");
  expect(plainStep("Bash: git push origin HEAD:main")).toBe("Ran a command");
  expect(plainStep("Read: /Users/leo/dev/app/src/api.ts")).toBe("Read api.ts");
  expect(plainStep("WebSearch: bun release notes")).toBe("Searched the web for bun release notes");
  expect(plainStep("Thinking about it")).toBe("Thinking about it");
  // The summary never shows a raw tool name.
  for (const t of ["mcp__linear-server__get_document: x", "ToolSearch: select:mcp__a__b", "Bash: ls", "Grep: foo", "TodoWrite"]) {
    expect(stepsSummary([{ text: t }], "step").text).not.toMatch(/mcp__|ToolSearch|Bash|Grep|TodoWrite/);
  }
});

test("placeByTime: no step notes before the conversation has loaded, then each before the first later block", () => {
  const notes = [{ at: at(5), text: "step done" }, { at: at(0.5), text: "early" }, { at: at(30), text: "latest" }];
  // Loading: nothing is placed (they used to all show under the loading line, then jump up).
  expect(placeByTime(notes, [], null, true).size).toBe(0);
  // Conversation in, but the steps' chats still loading: still nothing.
  expect(placeByTime(notes, [at(0), at(10)], { start: 0 }, false).size).toBe(0);
  const m = placeByTime(notes, [at(0), at(10)], { start: 0 }, true);
  expect(m.get(1)?.map((n) => n.text)).toEqual(["step done", "early"]);
  expect(m.get(2)?.map((n) => n.text)).toEqual(["latest"]);
  expect(m.has(0)).toBe(false);
});

test("placeByTime: on a partial page, notes older than the first loaded message wait for Load earlier", () => {
  const m = placeByTime([{ at: at(1) }, { at: at(12) }], [at(10), at(20)], { start: 40 }, true);
  expect([...m.keys()]).toEqual([1]);
  // No messages yet in a fresh chat: notes still show.
  expect(placeByTime([{ at: at(1) }], [], { start: 0 }, true).get(0)?.length).toBe(1);
});

test("wakeLabel: tool ticket updates say 'task'; other board wakes keep 'Board update'", () => {
  expect(wakeLabel("1 update from a tool ticket")).toBe("Update from 1 task");
  expect(wakeLabel("3 updates from tool tickets")).toBe("Updates from 3 tasks");
  expect(wakeLabel("2 updates from tickets in this group")).toBe("Updates from 2 tasks");
  expect(wakeLabel("every tool ticket finished")).toBe("Every task finished");
  expect(wakeLabel("1 update from a child ticket")).toBe("Board update: 1 update from a child ticket");
  expect(wakeLabel("the meeting is over")).toBe("The meeting is over");
  expect(wakeLabel("status refresh")).toBe("Board update: status refresh");
});

test("labelOutside: only the outside session's message moves left; the user's own same text before it stays theirs", () => {
  type E = { uuid: string; at: string; role: string; kind: string; text: string; peer?: { dir: "in" | "out"; ticketId: string | null; outside?: string } };
  const u = (uuid: string, min: number, text: string, extra = {}): E => ({ uuid, at: at(min), role: "user", kind: "text", text, ...extra });
  const entries: E[] = [
    u("a", 0, "ship it"),
    u("b", 10, "ship it\n\n<ckanban-context>steer</ckanban-context>"),
    u("c", 11, "ship it"),
    { uuid: "d", at: at(12), role: "assistant", kind: "text", text: "ship it" },
    u("e", 13, "hello", { peer: { dir: "in" as const, ticketId: "t_1" } }),
  ];
  expect(labelOutside(entries, [])).toBe(entries);
  expect(labelOutside(entries, [{ at: at(20), text: "nothing", host: "Claude" }])).toBe(entries);
  const out = labelOutside(entries, [{ at: at(10), text: "ship  it", host: "Claude Code" }]);
  expect(out.map((e) => e.peer?.outside ?? null)).toEqual([null, "Claude Code", null, null, null]);
  expect(out[0]).toBe(entries[0]);
  // A ticket's message with the same text is never taken; two marks take two messages.
  const two = labelOutside(entries, [{ at: at(10), text: "ship it", host: "Claude" }, { at: at(10), text: "ship it", host: "Claude" }, { at: at(13), text: "hello", host: "Claude" }]);
  expect(two.map((e) => e.peer?.outside ?? null)).toEqual([null, "Claude", "Claude", null, null]);
});

test("labelOutside: a user's same text just before the mark, a much later one, or a mark before the loaded page stays the user's", () => {
  const sec = (s: number) => new Date(Date.UTC(2026, 9, 25, 6, 0) + s * 1000).toISOString();
  const u = (uuid: string, at: string, text: string) => ({ uuid, at, role: "user", kind: "text", text });
  const entries = [u("mine", sec(0), "yes"), u("theirs", sec(3), "yes"), u("later", sec(24 * 3600), "continue")];
  const marks = [{ at: sec(2), text: "yes", host: "Claude Code" }, { at: sec(10), text: "continue", host: "Claude Code" }];
  expect(labelOutside(entries, marks).map((e) => (e as { peer?: { outside?: string } }).peer?.outside ?? null)).toEqual([null, "Claude Code", null]);
  expect(labelOutside(entries, marks, sec(30))).toBe(entries);
  // The oldest loaded message is the outside one itself (its mark a moment before): still labelled.
  expect(labelOutside(entries, marks, sec(3)).map((e) => (e as { peer?: { outside?: string } }).peer?.outside ?? null)).toEqual([null, "Claude Code", null]);
});

test("labelOutside: a mark whose message is still queued or unsent takes nothing; the wait counts from leaving the queue", () => {
  const sec = (s: number) => new Date(Date.UTC(2026, 9, 25, 6, 0) + s * 1000).toISOString();
  const u = (uuid: string, at: string, text: string) => ({ uuid, at, role: "user", kind: "text", text });
  const outside = (e: object) => (e as { peer?: { outside?: string } }).peer?.outside ?? null;
  // Stop left the outside "continue" unsent; the user then typed "continue" themselves.
  const mine = [u("mine", sec(60), "continue")];
  const mark = { at: sec(0), text: "continue", host: "Claude Code", qid: "q1" };
  expect(labelOutside(mine, [mark], undefined, new Set(["q1"]))).toBe(mine);
  expect(labelOutside(mine, [mark], undefined, new Set()).map(outside)).toEqual(["Claude Code"]);
  // Waited 2 hours for a folder slot, read at 2h: labelled when it left the queue then, not after a plain 30 minutes.
  const late = [u("late", sec(7200 + 5), "continue")];
  expect(labelOutside(late, [mark]).map(outside)).toEqual([null]);
  expect(labelOutside(late, [{ ...mark, out: sec(7200 + 6) }]).map(outside)).toEqual(["Claude Code"]);
});

test("outsideKey: same key for a fresh copy of the same marks; changes with a new mark, out or a held message leaving", () => {
  const marks = [{ at: "a", text: "x", host: "Claude", qid: "q1" }];
  const k = outsideKey(marks, [{ id: "q1" }]);
  expect(outsideKey(JSON.parse(JSON.stringify(marks)), [{ id: "q1" }])).toBe(k);
  expect(outsideKey(marks, [])).not.toBe(k);
  expect(outsideKey([{ ...marks[0], out: "b" }], [{ id: "q1" }])).not.toBe(k);
  expect(outsideKey([...marks, { at: "c", text: "y", host: "Claude" }], [{ id: "q1" }])).not.toBe(k);
  expect(outsideKey(undefined, [])).toBe("");
});

test("a handed-off chat's own cards go inside its fold, not loose before it", () => {
  // Blocks: 0 = Claude's chat folded, 1 = Codex's chat folded, 2 and 3 = Gemini's messages.
  const blockAts = ["2026-12-11T01:00:00Z", "2026-12-11T02:00:00Z", "2026-12-11T02:01:00Z", "2026-12-11T02:05:00Z"];
  const tries = [{ at: "2026-12-11T00:50:00Z", n: "claude" }, { at: "2026-12-11T01:50:00Z", n: "codex" }, { at: "2026-12-11T02:06:00Z", n: "gemini" }];
  const { main, folded } = splitFolded(placeByTime(tries, blockAts, { start: 0 }, true), new Set([0, 1]));
  expect(folded.get(0)?.map((t) => t.n)).toEqual(["claude"]);
  expect(folded.get(1)?.map((t) => t.n)).toEqual(["codex"]);
  expect([...main.entries()].map(([i, ts]) => [i, ts.map((t) => t.n)])).toEqual([[4, ["gemini"]]]);
});

test("background bar: a task's text is one line, and commands are told apart from plain descriptions", () => {
  expect(taskLine("Remove spending cap server side")).toEqual({ text: "Remove spending cap server side", command: false });
  expect(taskLine("cargo build && bun test test/contract/board-cards.test.ts")).toEqual({ text: "cargo build && bun test test/contract/board-cards.test.ts", command: true });
  expect(taskLine("cd rust && ~/.cargo/bin/cargo test\n  --workspace 2>&1 | tail")).toEqual({ text: "cd rust && ~/.cargo/bin/cargo test", command: true });
  expect(taskLine("bun run build:web")).toEqual({ text: "bun run build:web", command: true });
  expect(taskLine("Count timeouts")).toEqual({ text: "Count timeouts", command: false });
  expect(taskLine("   ")).toEqual({ text: "Background task", command: false });
});

test("waitingIdle: the run only waits on its tasks while the live line says so, not while it answers a new message", () => {
  const tasks = [{ id: "1", description: "x", startedAt: "2026-12-22T00:00:00Z" }];
  expect(waitingIdle(tasks, "Waiting for background task: x")).toBe(true);
  expect(waitingIdle(tasks, "Waiting for 2 background tasks")).toBe(true);
  expect(waitingIdle(tasks, "Claude is thinking…")).toBe(false);
  expect(waitingIdle(null, "Waiting for 2 background tasks")).toBe(false);
  expect(waitingIdle([], "Waiting for 2 background tasks")).toBe(false);
});
