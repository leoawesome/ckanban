import { describe, expect, test } from "bun:test";
import { askMessage, editBoxTitle, editChip, type EditCheck } from "./editCheckText";

const check = (outside: string[], unchanged: string[] = [], moreOutside = 0): EditCheck =>
  ({ at: "2026-12-10T00:00:00Z", outside, moreOutside, unchanged, moreUnchanged: 0 });

describe("changed outside Claude's edits", () => {
  test("the chip counts outside files only", () => {
    expect(editChip(check(["a.ts", "b.ts"], [], 1))).toBe("3 changed outside Claude's edits");
    expect(editChip(check([], ["c.ts"]))).toBeNull();
    expect(editChip(null)).toBeNull();
  });

  test("the box title", () => {
    expect(editBoxTitle(check(["a.ts"]))).toBe("1 file changed outside Claude's edits");
    expect(editBoxTitle(check([], ["c.ts", "d.ts"]))).toBe("Claude edited 2 files that show no change");
  });

  test("the question lists both kinds and asks for no change", () => {
    const m = askMessage(check(["a.ts"], ["c.ts"], 2));
    expect(m).toContain("- `a.ts`\n- and 2 more");
    expect(m).toContain("show no change now:\n- `c.ts`");
    expect(m).toContain("Don't change anything yet.");
  });
});
