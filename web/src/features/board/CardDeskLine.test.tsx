import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CardByline, CardDeskLine } from "./CardDeskLine";
import { cardDesk } from "../ticket/deskView";

const desk = cardDesk({ status: "in_progress", desk: { state: "working", who: "reviewer" } }, "codex", { now: 0 });
const props = { desk, ticketId: "one", ai: "codex" };

test("a working card keeps time and a numeric step count alongside the seated face", () => {
  const time = "3m";
  const html = renderToStaticMarkup(createElement(CardByline, { ...props, time })) + renderToStaticMarkup(createElement(CardDeskLine, {
    ...props, time, id: "one-turn", desk: { ...desk, note: "2 of 3", edge: { steps: 3, done: 1, kind: "working" } },
  }));
  expect(html).toContain('id="one-turn"');
  expect(html).toContain('dk-m-work');
  expect(html).toContain('aria-label="@reviewer"');
  expect(html).toContain("2 of 3");
  expect(html).toContain(">@reviewer<");
  expect(html).toContain('value="1" max="3"');
  expect(html).toContain(time);
  expect(html).toContain(">Working<");
  expect(html).not.toContain("dk-edge");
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
