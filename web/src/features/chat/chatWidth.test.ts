import { Window } from "happy-dom";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const px = (name: string) => Number(css.match(new RegExp(`--${name}: (\\d+)px;`))?.[1]);

// The column was 1100px in the middle while a reply's lines end after about 750px, so all the room was on the right.
test("a ticket's chat column is as wide as a reply, so the space left and right of it is equal", () => {
  const win = new Window({ width: 1280 });
  const doc = win.document;
  doc.head.appendChild(doc.createElement("style")).textContent = css;
  // Override the token so a hard-coded copy of today's width cannot pass.
  doc.body.innerHTML = '<div class="panel-main" style="--chat-max: 813px"><div class="chat ticket-chat floats"></div></div>';
  const ticket = win.getComputedStyle(doc.querySelector(".ticket-chat")!);
  expect(ticket.getPropertyValue("--read-max")).toBe("813px");
  // The face and its gap (36px) and the longest lines in their bubble (about 750px).
  expect(px("chat-max")).toBeGreaterThanOrEqual(786);
  expect(px("chat-max")).toBeLessThanOrEqual(820);
});
