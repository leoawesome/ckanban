import { describe, expect, test } from "bun:test";
import { aliasVersion, isClaudeModel, modelLabel, modelOptions, modelWarning, pickerLabel, setClaudeModels, setLearnedVersions, usedVersion } from "./models";

describe("modelWarning", () => {
  test("aliases and current versions never warn", () => {
    setLearnedVersions({ sonnet: "5.5" });
    expect(modelWarning("sonnet")).toBeNull();
    expect(modelWarning("opus[1m]")).toBeNull();
    expect(modelWarning("claude-sonnet-5-5")).toBeNull();
    expect(modelWarning(null)).toBeNull();
  });
  test("an older version is a soft note with the family to switch to", () => {
    setLearnedVersions({ sonnet: "5.5" });
    const w = modelWarning("claude-sonnet-4-6");
    expect(w?.level).toBe("old");
    expect(w?.family).toBe("sonnet");
  });
  test("a model Claude said is gone wins, only while it is still the model", () => {
    setLearnedVersions({});
    expect(modelWarning("claude-sonnet-4-6", "claude-sonnet-4-6")?.level).toBe("gone");
    expect(modelWarning("claude-opus-5-5", "claude-sonnet-4-6")).toBeNull();
    expect(modelWarning("claude-mythos-1-0", "claude-mythos-1-0")?.family).toBeNull();
  });
});

describe("usedVersion", () => {
  test("marks the current version as new in its first days", () => {
    const now = Date.parse("2026-12-10T00:00:00Z");
    setLearnedVersions({ sonnet: "5.6" }, { sonnet: "2026-12-08T00:00:00Z" });
    expect(usedVersion("claude-sonnet-5-6", now)).toEqual({ label: "Sonnet 5.6", isNew: true, since: "2026-12-08T00:00:00Z" });
    expect(usedVersion("claude-sonnet-5-5", now)?.isNew).toBe(false);
    expect(usedVersion("claude-sonnet-5-6", now + 8 * 86_400_000)?.isNew).toBe(false);
    expect(usedVersion(null)).toBeNull();
  });
});

describe("Claude Code's own model list", () => {
  const list = [
    { id: "opus", label: "Opus 5.6", resolved: "claude-opus-5-6" },
    { id: "saga", label: "Saga 6", resolved: "claude-saga-6" },
    { id: "claude-opus-5-5", label: "Opus 5.5", resolved: "claude-opus-5-5", older: true },
  ];
  test("names, order and a brand new model come from it", () => {
    setLearnedVersions({ opus: "5.5" });
    setClaudeModels(list);
    try {
      expect(modelOptions()).toEqual([{ value: "opus", label: "Opus 5.6" }, { value: "saga", label: "Saga 6" }, { value: "claude-opus-5-5", label: "Opus 5.5", older: true }]);
      expect(modelOptions("claude-opus-4-1").at(-1)).toEqual({ value: "claude-opus-4-1", label: "claude-opus-4-1" });
      expect([pickerLabel("saga"), modelLabel("opus"), modelLabel("claude-saga-6"), aliasVersion("opus")]).toEqual(["Saga 6", "Opus 5.6", "Saga 6", "5.6"]);
      expect(isClaudeModel("saga")).toBe(true);
      expect(modelWarning("claude-opus-5-5")?.level).toBe("old");
      expect(modelWarning("saga")).toBeNull();
    } finally { setClaudeModels(null); }
  });
  test("the server's stand-in names don't count as its list", () => {
    setLearnedVersions({ opus: "5.6" });
    setClaudeModels([{ id: "opus", label: "Opus 5.5" }]);
    expect(pickerLabel("opus")).toBe("Opus 5.6");
    expect(modelOptions().map((o) => o.value)).toEqual(["opus", "fable", "sonnet", "haiku"]);
  });
});
