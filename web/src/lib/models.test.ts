import { describe, expect, test } from "bun:test";
import { modelWarning, setLearnedVersions, usedVersion } from "./models";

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
