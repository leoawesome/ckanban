import { expect, test } from "bun:test";
import { plainPreview, waitedFor } from "./time";

test("waitedFor: the Inbox's coarse waiting time", () => {
  const at = Date.parse("2026-10-10T12:00:00Z");
  const ago = (ms: number) => new Date(at - ms).toISOString();
  expect(waitedFor(ago(20_000), at)).toBe("just now");
  expect(waitedFor(ago(12 * 60_000), at)).toBe("12m");
  expect(waitedFor(ago(9 * 3600_000 + 59 * 60_000), at)).toBe("9h");
  expect(waitedFor(ago(28 * 3600_000), at)).toBe("1d 4h");
  expect(waitedFor(ago(48 * 3600_000), at)).toBe("2d");
  // A clock a little ahead never shows a negative wait.
  expect(waitedFor(ago(-5000), at)).toBe("just now");
});

test("a one-line preview shows tick boxes as signs, not as [x] and [ ]", () => {
  expect(plainPreview("Left to do:\n- [x] **Paint** the door\n- [ ] Oil\n1. [X] Hinges")).toBe("Left to do: ☑︎ Paint the door ☐︎ Oil 1. ☑︎ Hinges");
  // Brackets inside a line are words.
  expect(plainPreview("Mark it [x] when done, see [the list](a.md)")).toBe("Mark it [x] when done, see the list");
});
