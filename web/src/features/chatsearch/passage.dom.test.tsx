import { Window } from "happy-dom";
import { expect, test } from "bun:test";
import { revealPassage } from "./passage";

function jump(html: string, query: string, height = 20) {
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
    return new window.DOMRect(0, -1200, 70, height);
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

test("center the shortest passage, earliest on ties, falling back if Markdown hides a word", () => {
  const match = (text: string, query: string) => jump('<div class="reply-text">' + text + '</div>', query).selected;
  expect(match("It takes time. Other bakeries <b>do</b> it too.", "bakeries do it")).toBe("bakeries do it");
  expect(match("The button reloads the page", "reloads the page")).toBe("reloads the page");
  expect(match("The round one or the older one. One older.", "one older one")).toBe("older one");
  expect(match("看见新店见", "见 店")).toBe("店见");
  expect(match("The button reloads", "reloads the page")).toBe("The");
});

test("a passage taller than the chat starts at its top", () => {
  expect(jump('<div class="reply-text">First ' + "line ".repeat(400) + 'last</div>', "last first", 900).top).toBe(300);
});
