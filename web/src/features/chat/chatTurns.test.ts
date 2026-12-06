import { expect, test } from "bun:test";
import { dividerLabel, heldSteps, layoutTurns, mergeTurnSteps, placeByTime, plainActivity, plainAction, plainStep, shortStep, stepsSummary, wakeLabel } from "./chatTurns";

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

test("mergeTurnSteps: one steps group per turn, after the turn's last block, steps in order", () => {
  type B = { kind: string; id: string; items?: string[] };
  const blocks: B[] = [
    { kind: "entry", id: "u1" },
    { kind: "tools", id: "t1", items: ["a", "b"] },
    { kind: "entry", id: "r1" },
    { kind: "tools", id: "t2", items: ["c"] },
    { kind: "entry", id: "r2" },
    { kind: "entry", id: "u2" },
    { kind: "tools", id: "t3", items: ["d"] },
  ];
  const start = [true, true, false, false, false, true, true];
  const merged = mergeTurnSteps(blocks, start, (gs) => ({ kind: "tools", id: gs[0].id, items: gs.flatMap((g) => g.items!) }));
  expect(merged.map((b) => b.id)).toEqual(["u1", "r1", "r2", "t1", "u2", "t3"]);
  expect(merged[3].items).toEqual(["a", "b", "c"]);
  // Nothing to merge: the same blocks.
  expect(mergeTurnSteps(blocks.slice(0, 3), [true, true, false], () => { throw new Error("no merge"); }).map((b) => b.id)).toEqual(["u1", "r1", "t1"]);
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
  expect(wakeLabel("status refresh")).toBe("Board update: status refresh");
});

test("heldSteps: the turn's steps line moves under a reply still arriving, only when nothing else is between", () => {
  const kinds = ["entry", "tools"];
  expect(heldSteps({ kinds, arriving: true, between: false, divider: false })).toBe(1);
  expect(heldSteps({ kinds, arriving: false, between: false, divider: false })).toBe(-1);
  expect(heldSteps({ kinds, arriving: true, between: true, divider: false })).toBe(-1);
  expect(heldSteps({ kinds, arriving: true, between: false, divider: true })).toBe(-1);
  expect(heldSteps({ kinds: ["tools", "entry"], arriving: true, between: false, divider: false })).toBe(-1);
  expect(heldSteps({ kinds: [], arriving: true, between: false, divider: false })).toBe(-1);
});
