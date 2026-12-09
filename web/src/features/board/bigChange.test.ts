import { describe, expect, test } from "bun:test";
import { bigChangeChipText, bigChangeFacts, bigChangeOf, splitMessage } from "./bigChange";

const b = { lines: 1234, files: 1, limit: 400 };

describe("big change", () => {
  test("only open tickets show it", () => {
    expect(bigChangeOf({ status: "review", bigChange: b })).toEqual(b);
    expect(bigChangeOf({ status: "done", bigChange: b })).toBeNull();
    expect(bigChangeOf({ status: "review" })).toBeNull();
  });
  test("plain words with thousands", () => {
    expect(bigChangeChipText(b)).toBe("1,234 lines to review");
    expect(bigChangeFacts(b)).toContain("1,234 lines changed in 1 file, past this board's limit of 400.");
    expect(bigChangeFacts({ ...b, files: 3 })).toContain("in 3 files");
    expect(splitMessage(b)).toContain("splitting the rest of the work into tasks");
  });
});
