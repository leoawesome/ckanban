import { describe, expect, test } from "bun:test";
import { aiSummary, boardFields, changes, checksSummary, generalSummary, problemText, SECTIONS, toolsSummary, unsavedText, workSummary, type BoardValues, type FieldMap } from "./boardSettingsText";

describe("unsaved changes", () => {
  const opened: FieldMap = {
    name: { section: "general", value: "app" },
    model: { section: "ai", value: "" },
    copyFiles: { section: "work", value: [".env"] },
    cap: { section: "checks", value: "" },
  };
  test("nothing changed", () => {
    expect(changes(opened, { ...opened })).toEqual({ count: 0, sections: [] });
  });
  test("counts each changed setting and lists its sections in side-list order", () => {
    const now: FieldMap = { ...opened, cap: { section: "checks", value: "5" }, name: { section: "general", value: "app2" }, copyFiles: { section: "work", value: [".env", ".env.local"] } };
    expect(changes(opened, now)).toEqual({ count: 3, sections: ["general", "work", "checks"] });
  });
  test("a value changed back is not a change", () => {
    expect(changes(opened, { ...opened, copyFiles: { section: "work", value: [".env"] } }).count).toBe(0);
  });
  test("footer words", () => {
    expect(unsavedText(1)).toBe("1 unsaved change");
    expect(unsavedText(4)).toBe("4 unsaved changes");
    expect(problemText({ section: "checks", text: "Fix the spending cap" })).toBe("Fix the spending cap in Checks and limits.");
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
    expect(checksSummary("", null)).toBe("No done check · no spending cap");
    expect(checksSummary("npm test", 5)).toBe("Done check on · $5 cap per run");
    expect(toolsSummary(true, "all", 0)).toBe("Artifacts on · all connectors");
    expect(toolsSummary(false, "some", 1)).toBe("Artifacts off · 1 connector");
    expect(toolsSummary(true, "none", 3)).toBe("Artifacts on · no connectors");
  });
});

// The form as a board with default task models opens it.
const opened: BoardValues = {
  name: "app", path: "/tmp/app", keepAwake: true,
  boardAi: "claude", model: "", effort: "", ultracode: false, mainModel: "",
  helperAis: { huddleProvider: "claude", helperProvider: "claude" },
  aiDefaults: { codex: { model: "", effort: "" }, gemini: { model: "", effort: "" }, grok: { model: "", effort: "" } },
  tasks: { review: { model: "opus", effort: "high" } },
  workspace: "worktree", folderTurns: false, copyFiles: [".env", ".env.local"], setupCommand: "npm ci", cleanupCommand: "",
  detected: { at: "2026-12-10T10:00:00Z", copyFiles: [".env"], setupCommand: "npm ci", setupFrom: ["package-lock.json"] },
  doneCheck: "", reviewText: "400", capText: "", stallText: "20", freshText: "",
  artifacts: true, connectorMode: "some", keepConnectors: ["Gmail", "Slack"],
};
const count = (now: Partial<BoardValues>) => changes(boardFields(opened), boardFields({ ...opened, ...now }));

describe("unsaved count", () => {
  test("Who does tasks follows AI and models and owns the main ticket model", () => {
    expect(SECTIONS.map(s => s.id)).toEqual(["general", "ai", "tasks", "work", "checks", "tools"]);
    expect(count({ mainModel: "opus" })).toEqual({ count: 1, sections: ["tasks"] });
    expect(count({ model: "opus", tasks: {} })).toEqual({ count: 2, sections: ["ai", "tasks"] });
  });

  test("nothing changed", () => {
    expect(count({})).toEqual({ count: 0, sections: [] });
  });

  test("a task row changed and changed back is no change, whatever keys it holds", () => {
    expect(count({ tasks: { review: { provider: "", effort: "high", model: "opus" } } }).count).toBe(0);
  });

  test("who, model and effort of one kind are one change in Who does tasks; a reset row too", () => {
    expect(count({ tasks: { review: { teammate: "hoot", provider: "codex", model: "", effort: "low" } } })).toEqual({ count: 1, sections: ["tasks"] });
    expect(count({ tasks: {} })).toEqual({ count: 1, sections: ["tasks"] });
  });

  test("Detect again with a new result counts in Where tickets work, even with the same files and command", () => {
    const again = { ...opened.detected!, at: "2026-12-12T09:00:00Z" };
    expect(count({ detected: again })).toEqual({ count: 1, sections: ["work"] });
  });

  test("files and connectors ticked again in another order are no change", () => {
    expect(count({ copyFiles: [".env.local", ".env"], keepConnectors: ["Slack", "Gmail"] }).count).toBe(0);
    expect(count({ keepConnectors: ["Slack"] })).toEqual({ count: 1, sections: ["tools"] });
  });
});
