import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CardFoot } from "./CardFoot";
import { cardDesk } from "../ticket/deskView";

const desk = cardDesk({ status: "in_progress", desk: { state: "working", who: "reviewer" } }, "codex", { now: 0 });
const draw = (props: Partial<Parameters<typeof CardFoot>[0]>) => renderToStaticMarkup(createElement(CardFoot, { desk, ai: "codex", ...props }));

test("a working card keeps a numeric step count beside the seated face, its bar above", () => {
  const html = draw({ id: "one-turn", desk: { ...desk, note: "Step 2 of 3", edge: { steps: 3, done: 1, kind: "working" } } });
  expect(html).toContain('id="one-turn"');
  expect(html).toContain("dk-m-work");
  expect(html).toContain('aria-label="@reviewer"');
  expect(html).toContain(">@reviewer<");
  expect(html).toContain('value="1" max="3"');
  expect(html.indexOf("<progress")).toBeLessThan(html.indexOf("card-foot"));
  expect(html).toContain(">Step 2 of 3<");
  expect(html).not.toContain(">Working<");
});

test("no step falls back to Working, and a status takes the place of the desk's words and the face's mark", () => {
  expect(draw({})).toContain(">Working<");
  const waiting = cardDesk({ status: "review", desk: { state: "pick", who: "reviewer" } }, "codex", { now: 0 });
  const html = draw({ desk: waiting, status: "Limit", action: createElement("button", null, "Pick") });
  expect(html).toContain(">Limit<");
  expect(html).not.toContain("Who carries on?");
  expect(html).not.toContain("dk-m-need");
  expect(html).toContain(">Pick<");
});
