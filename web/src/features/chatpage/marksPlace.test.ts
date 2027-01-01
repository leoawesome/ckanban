import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

// Marks.tsx draws them right inside `.chatp-body > .chat`. Without a place of its own there, the next box up is the whole
// page, and they stood over the tickets at the far right.
test("the marks are placed against the chat in the middle, not the whole page", () => {
  expect(/\.chatp-marks \{[^}]*position: absolute;/.test(css)).toBe(true);
  expect(/\.chatp-body > \.chat \{[^}]*position: relative;/.test(css)).toBe(true);
});
