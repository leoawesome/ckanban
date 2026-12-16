import { expect, test } from "bun:test";
import { listKey } from "./snippetText";

test("Enter picks a row, and never sends the message while only greyed rows are listed", () => {
  expect(listKey("Enter", 3, 1)).toBe("pick");
  expect(listKey("Tab", 3, 1)).toBe("pick");
  expect(listKey("Enter", 1, 0)).toBe("hold");
  expect(listKey("Tab", 1, 0)).toBe("pass");
  // The "No snippets yet" help lists nothing: Enter sends as always.
  expect(listKey("Enter", 0, 0)).toBe("pass");
});
