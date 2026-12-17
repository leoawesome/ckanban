import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CardDeskLine } from "./CardDeskLine";
import { cardDesk } from "../ticket/deskView";

const desk = cardDesk({ status: "in_progress", desk: { state: "working", who: "reviewer" } }, "codex", { now: 0 });
const props = { desk, ticketId: "one", ai: "codex" };

test("a working card keeps the full activity and progress alongside the seated name", () => {
  const activity = "Checking " + "a very long file name ".repeat(10);
  const html = renderToStaticMarkup(createElement(CardDeskLine, {
    ...props, activity, id: "one-turn", desk: { ...desk, note: "2 of 3", edge: { steps: 3, done: 1, kind: "working" } },
  }));
  expect(html).toContain('id="one-turn"');
  expect(html).toContain('class="live-dot" aria-hidden="true"');
  expect(html).toContain("@reviewer");
  expect(html).toContain("2 of 3");
  expect(html).toContain(activity);
  expect(html).toContain("1 of 3 steps done");
  expect(html).not.toContain("md-frame");
});

test("no activity has a fallback and a waiting card keeps Pick", () => {
  expect(renderToStaticMarkup(createElement(CardDeskLine, props))).toContain(">Working<");
  const waiting = cardDesk({ status: "review", desk: { state: "pick", who: "reviewer" } }, "codex", { now: 0 });
  const html = renderToStaticMarkup(createElement(CardDeskLine, { ...props, desk: waiting, onPick() {} }));
  expect(html).toContain("Who carries on?");
  expect(html).toContain(">Pick<");
  expect(html).not.toContain("live-dot");
});
