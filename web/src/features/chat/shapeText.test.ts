import { describe, expect, test } from "bun:test";
import { linesText, shapeAllowed, shapeChangeMessage, shapeChip, shapeWaiting } from "./shapeText";

const item = { at: "2026-12-10T10:00:00Z", note: "", screenshots: [], files: [] };

describe("shape check", () => {
  test("standalone tickets and main tickets without tasks get it", () => {
    expect(shapeAllowed({})).toBe(true);
    expect(shapeAllowed({ main: true })).toBe(true);
    expect(shapeAllowed({ main: true, familyCard: { tasks: 0 } })).toBe(true);
    expect(shapeAllowed({ main: true, familyCard: { tasks: 2 } })).toBe(false);
    expect(shapeAllowed({ tool: true })).toBe(false);
  });
  test("waits until the user answers or a run starts", () => {
    expect(shapeWaiting({ shape: item }, item, false)).toBe(true);
    expect(shapeWaiting({ shape: item }, item, false, "2026-12-10T09:00:00Z")).toBe(true);
    expect(shapeWaiting({ shape: item }, item, false, "2026-12-10T10:01:00Z")).toBe(false);
    expect(shapeWaiting({ shape: item }, item, true)).toBe(false);
    expect(shapeWaiting({ shape: null }, item, false)).toBe(false);
    expect(shapeWaiting({ shape: { ...item, at: "2026-12-10T11:00:00Z" } }, item, false)).toBe(false);
  });
  test("card chip and words", () => {
    expect(shapeChip({ shape: item, status: "review" }, false)).toBe(true);
    expect(shapeChip({ shape: item, status: "review" }, true)).toBe(false);
    expect(shapeChip({ shape: item, status: "done" }, false)).toBe(false);
    expect(linesText(1)).toBe("1 line");
    expect(linesText(1234)).toBe("1,234 lines");
    expect(linesText(null)).toBe("");
    expect(shapeChangeMessage("  keep one file ")).toBe("Change the shape: keep one file");
  });
});
