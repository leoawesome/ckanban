import { expect, test } from "bun:test";
import type { BrowsersState } from "../../lib/api";
import { allowedText } from "./browserLabels";

test("a board choice in parentheses gives the default name alone", () => {
  const state = { boardBrowsers: [{ id: "day", name: "Everyday", default: true }] } as BrowsersState;
  expect(allowedText(state, null, "inline")).toBe("Everyday");
  expect(allowedText(state, [])).toBe("Default only (Everyday)");
  expect(allowedText(state, [{ kind: "board", id: "day" }], "inline")).toBe("Everyday");
});
