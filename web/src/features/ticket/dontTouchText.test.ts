import { describe, expect, test } from "bun:test";
import { cardChip, checkedPattern, flagTitle, foldNote, listLines, matchedWhy, readLines, undoMessage, type DontTouchCheck } from "./dontTouchText";

// The same cases as `rust/board/src/tickets/dont_touch.rs` (`CLASSIFY`): the page and the board sort lines alike.
const CLASSIFY: [string, string | null][] = [
  ["src/core/", "src/core/"],
  ["web/src/app/styles.css", "web/src/app/styles.css"],
  ["./src/ui", "src/ui"],
  ["- `rust/board/`", "rust/board/"],
  ["README.md", "README.md"],
  [".env", ".env"],
  ["*.lock", "*.lock"],
  ["src/**/*.test.ts", "src/**/*.test.ts"],
  ["No new helper files", null],
  ["Don't change how dates are stored", null],
  ["docs", null],
  ["/etc/hosts", null],
  ["~/notes.md", null],
  ["../other/x.ts", null],
  ["https://example.com/x", null],
  ["e.g.", null],
  ["", null],
];

const check = (crossed: { file: string; line: string }[], more = 0): DontTouchCheck =>
  ({ at: "t", crossed, moreCrossed: more, changed: 3, from: "changes" });

describe("don't-touch list", () => {
  test("lines sort like the board's", () => {
    for (const [line, want] of CLASSIFY) expect([line, checkedPattern(line)]).toEqual([line, want]);
  });

  test("the box reads into lines", () => {
    expect(listLines("  src/core/ \n\n No new helper files \n")).toEqual(["src/core/", "No new helper files"]);
    expect(readLines("src/core/\nNo new helper files")).toEqual([
      { text: "src/core/", kind: "checked" }, { text: "No new helper files", kind: "rule" },
    ]);
    expect(foldNote(0, true)).toBe("optional");
    expect(foldNote(0)).toBe("add files, folders or rules");
    expect(foldNote(4)).toBe("4 lines");
  });

  test("card chip: warning, quiet note or nothing", () => {
    const list = ["src/core/", "No new helper files"];
    expect(cardChip({ dontTouch: list, dontTouchCheck: check([{ file: "src/core/a.ts", line: "src/core/" }]) }))
      .toEqual({ tone: "warn", text: "Changed 1 don't-touch file" });
    expect(cardChip({ dontTouch: list, dontTouchCheck: check([{ file: "a", line: "a" }, { file: "b", line: "b" }], 1) })?.text)
      .toBe("Changed 3 don't-touch files");
    expect(cardChip({ dontTouch: list, dontTouchCheck: check([]) })).toEqual({ tone: "ok", text: "Stayed inside the list" });
    // No list, or not checked yet: no chip.
    expect(cardChip({ dontTouch: null, dontTouchCheck: check([]) })).toBeNull();
    expect(cardChip({ dontTouch: list, dontTouchCheck: null })).toBeNull();
    expect(cardChip({})).toBeNull();
  });

  test("details: why each file is listed and the undo request", () => {
    expect(matchedWhy({ file: "src/core/a.ts", line: "src/core/" })).toBe("inside src/core/");
    expect(matchedWhy({ file: "README.md", line: "README.md" })).toBe("on the list");
    expect(matchedWhy({ file: "bun.lock", line: "*.lock" })).toBe("matches *.lock");
    expect(flagTitle(1)).toBe("Changed 1 file on the don't-touch list");
    expect(flagTitle(2)).toBe("Changed 2 files on the don't-touch list");
    const msg = undoMessage(check([{ file: "src/core/a.ts", line: "src/core/" }]));
    expect(msg).toContain("- `src/core/a.ts` (inside src/core/)");
    expect(msg).toContain("put them back exactly as they were");
  });
});
