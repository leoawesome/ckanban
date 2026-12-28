import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const px = (name: string) => Number(css.match(new RegExp(`--${name}: (\\d+)px;`))?.[1]);

// The column was 1100px in the middle while a reply's lines end after about 750px, so all the room was on the right.
test("a ticket's chat column is as wide as a reply, so the space left and right of it is equal", () => {
  expect(css.includes(".panel-main .ticket-chat { --read-max: var(--chat-max); }")).toBe(true);
  // The face and its gap (36px) and the longest lines in their bubble (about 750px).
  expect(px("chat-max")).toBeGreaterThanOrEqual(786);
  expect(px("chat-max")).toBeLessThanOrEqual(820);
});
