import { describe, expect, test } from "bun:test";
import { aiSummary, boardFields, changes, deleteHelp, deleteQuestion, generalSummary, problemText, SECTIONS, unsavedText, workSummary, workLine, type BoardValues, type FieldMap } from "./boardSettingsText";

describe("unsaved changes", () => {
  const opened: FieldMap = {
    name: { section: "general", value: "app" },
    model: { section: "ai", value: "" },
    copyFiles: { section: "work", value: [".env"] },
    stall: { section: "checks", value: "20" },
  };
  test("nothing changed", () => {
    expect(changes(opened, { ...opened })).toEqual({ count: 0, sections: [] });
  });
  test("counts each changed setting and lists its sections in side-list order", () => {
    const now: FieldMap = { ...opened, stall: { section: "checks", value: "30" }, name: { section: "general", value: "app2" }, copyFiles: { section: "work", value: [".env", ".env.local"] } };
    expect(changes(opened, now)).toEqual({ count: 3, sections: ["general", "work", "checks"] });
  });
  test("a value changed back is not a change", () => {
    expect(changes(opened, { ...opened, copyFiles: { section: "work", value: [".env"] } }).count).toBe(0);
  });
  test("footer words", () => {
    expect(unsavedText(1)).toBe("1 unsaved change");
    expect(unsavedText(4)).toBe("4 unsaved changes");
    expect(problemText({ section: "checks", text: "Fix the stalled-run time" })).toBe("Fix the stalled-run time in Checks and limits.");
  });
});

describe("side list summaries", () => {
  test("each section", () => {
    expect(generalSummary("rocketbots", true, "Mac")).toBe("rocketbots · Mac stays awake");
    expect(generalSummary(" ", false, "computer")).toBe("No name · computer can sleep");
    expect(aiSummary("@scout", 4)).toBe("New tickets: @scout · 4 AIs");
    expect(aiSummary("Codex", 1)).toBe("New tickets: Codex · 1 AI");
    expect(workSummary(false, false, "npm ci\nnpm run build")).toBe("Own copy each · npm ci");
    expect(workSummary(false, true, "")).toBe("Own copy each");
    expect(workSummary(true, true, "npm ci")).toBe("In your folder · one at a time");
  });
});

// The form as a board with default task models opens it.
const opened: BoardValues = {
  name: "app", path: "/tmp/app", keepAwake: true,
  boardAi: "claude", model: "", effort: "", ultracode: false,
  helperAis: { huddleProvider: "claude", helperProvider: "claude" },
  aiDefaults: { codex: { model: "", effort: "" }, gemini: { model: "", effort: "" }, grok: { model: "", effort: "" } },
  tasks: { review: { model: "opus", effort: "high" } },
  workspace: "worktree", folderTurns: false, copyFiles: [".env", ".env.local"], setupCommand: "npm ci", cleanupCommand: "",
  detected: { at: "2026-12-10T10:00:00Z", copyFiles: [".env"], setupCommand: "npm ci", setupFrom: ["package-lock.json"] },
  doneCheck: "", reviewText: "400", stallText: "20", freshText: "",
  artifacts: true,
};
const count = (now: Partial<BoardValues>) => changes(boardFields(opened), boardFields({ ...opened, ...now }));

describe("unsaved count", () => {
  test("Who does tasks follows AI and models", () => {
    expect(SECTIONS.map(s => s.id)).toEqual(["general", "ai", "tasks", "work", "checks"]);
    expect(count({ model: "opus", tasks: {} })).toEqual({ count: 2, sections: ["ai", "tasks"] });
  });

  test("nothing changed", () => {
    expect(count({})).toEqual({ count: 0, sections: [] });
  });

  test("a task row changed and changed back is no change, whatever keys it holds", () => {
    expect(count({ tasks: { review: { provider: "", effort: "high", model: "opus" } } }).count).toBe(0);
  });

  test("who and effort step of one kind are one change in Who does tasks; a reset row too", () => {
    expect(count({ tasks: { review: { teammate: "hoot", provider: "codex", model: "", effort: "", effortStep: 1 } } })).toEqual({ count: 1, sections: ["tasks"] });
    expect(count({ tasks: { review: { model: "", effort: "", effortStep: -1 } } })).toEqual({ count: 1, sections: ["tasks"] });
    expect(count({ tasks: {} })).toEqual({ count: 1, sections: ["tasks"] });
  });

  test("Detect again with a new result counts in Where tickets work, even with the same files and command", () => {
    const again = { ...opened.detected!, at: "2026-12-12T09:00:00Z" };
    expect(count({ detected: again })).toEqual({ count: 1, sections: ["work"] });
  });

  test("files ticked again in another order are no change", () => {
    expect(count({ copyFiles: [".env.local", ".env"] }).count).toBe(0);
    expect(count({ artifacts: false })).toEqual({ count: 1, sections: ["general"] });
  });
});

test("deleting a board names what goes, for any number of tickets", () => {
  const rest = "this board's schedules, meetings and memory. This can't be undone.";
  expect(deleteQuestion(3)).toBe(`Deletes 3 tickets with their chats and the files made in them, and ${rest}`);
  expect(deleteQuestion(1)).toBe(`Deletes 1 ticket with its chat and the files made in it, and ${rest}`);
  expect(deleteQuestion(0)).toBe(`Deletes ${rest}`);
  expect(deleteQuestion(null)).toBe(`Deletes all tickets with their chats and the files made in them, and ${rest}`);
  const folder = "Your folder and its version history stay as they are.";
  expect(deleteHelp(3)).toBe(`Deletes its 3 tickets with their chats and files. ${folder}`);
  expect(deleteHelp(1)).toBe(`Deletes its 1 ticket with its chat and files. ${folder}`);
  expect(deleteHelp(0)).toBe(`It has no tickets. ${folder}`);
  expect(deleteHelp(null)).toBe(`Deletes all its tickets with their chats and files. ${folder}`);
});

test("what works on a board and stops with it, before the board is deleted", () => {
  const run = (id: string) => ({ kind: "run", id });
  expect(workLine([])).toBe("");
  expect(workLine([run("t_1")])).toBe("1 ticket is working and will be stopped.");
  expect(workLine([run("t_1"), run("t_2"), run("t_3")])).toBe("3 tickets are working and will be stopped.");
  // A visitor and a side question belong to their ticket: it counts once.
  expect(workLine([run("t_1"), { kind: "visitor", id: "t_1" }, { kind: "question", id: "t_1" }])).toBe("1 ticket is working and will be stopped.");
  expect(workLine([{ kind: "quickChat", id: "q_1" }])).toBe("1 quick chat is working and will be stopped.");
  // Two teammates at work in one meeting are one meeting.
  expect(workLine([{ kind: "huddle", id: "t_1", huddle: "h_1" }, { kind: "huddle", id: "t_1", huddle: "h_1" }])).toBe("1 meeting is working and will be stopped.");
  expect(workLine([{ kind: "job", id: "j_1" }])).toBe("1 command is running and will be stopped.");
  expect(workLine([{ kind: "job", id: "j_1" }, { kind: "job", id: "j_2" }])).toBe("2 commands are running and will be stopped.");
  expect(workLine([run("t_1"), run("t_2"), { kind: "quickChat", id: "q_1" }, { kind: "job", id: "j_1" }]))
    .toBe("2 tickets, 1 quick chat and 1 command are working and will be stopped.");
});

test("missing name and folder point to the Board heading", () => {
  expect(problemText({ section: "general", text: "Give the board a name" })).toBe("Give the board a name in Board.");
  expect(problemText({ section: "general", text: "Add the folder" })).toBe("Add the folder in Board.");
});
