import { Window } from "happy-dom";
import { expect, test } from "bun:test";
import { revealPassage } from "./passage";

function jump(html: string, query: string) {
  const window = new Window();
  const doc = window.document as unknown as Document;
  const log = doc.createElement("div");
  doc.body.append(log);
  log.innerHTML = '<div class="reply-text">Flowers elsewhere</div><div data-entry><b>Flowers</b>' + html + '</div>';
  const entry = log.querySelector<HTMLElement>("[data-entry]")!;
  log.scrollTop = 1500;
  Object.defineProperty(log, "clientHeight", { value: 600 });
  let selected = "";
  window.Range.prototype.getBoundingClientRect = function () {
    selected = this.toString();
    return new window.DOMRect(0, -1200, 70, 20);
  };
  let fallback = false;
  revealPassage(log, entry, query, center => { fallback = center; });
  return { selected, top: log.scrollTop, fallback };
}

test("center the first matching line in a tall reply, even across formatting", () => {
  expect(jump('<div class="reply-text"><p>Wildflowers</p><p><strong>Flo</strong>wers here</p><p>flowers later</p></div>', "flowers"))
    .toEqual({ selected: "Flowers", top: 10, fallback: false });
});

test("match user bubbles, preserving word boundaries between blocks", () => {
  expect(jump('<div class="conv-msg user"><p>Some</p><p>Flowers</p></div>', "flow").selected).toBe("Flow");
});

test("keep the message ring for text missing from the rendered body", () => {
  expect(jump('<div class="reply-text"><a href="/flowers">Garden</a></div>', "flowers").fallback).toBe(true);
});
