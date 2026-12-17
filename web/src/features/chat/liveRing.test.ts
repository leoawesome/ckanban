import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("the spinning ticket avatar fits inside the phone log even at 45 degrees", () => {
  const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8");
  const px = (token: string) => Number(css.match(new RegExp(token + ": (\\d+)px"))![1]);
  const size = css.match(/--turn-av: calc\(var\((--tap)\) - var\((--sp-\w+)\)\)/)!;
  const face = px(size[1]) - px(size[2]);
  const inset = Number(css.match(/\.turn-av\.ringing::after\s*\{[^}]*inset: -(\d+)px/)![1]);
  // The browser counts the rotated square's corners in scrollHeight even though the ring looks circular.
  const overhang = ((face + 2 * inset) * Math.SQRT2 - face) / 2;
  const phone = css.match(/\.panel-main \.chat-log \{ padding: [^;]+var\((--sp-\w+)\);/)![1];
  const ticket = css.match(/\.ticket-chat > \.chat-log \{ padding-bottom: var\((--sp-\w+)\);/)?.[1];
  expect(px(ticket ?? phone)).toBeGreaterThanOrEqual(overhang);
});

test("Thinking and the first step keep the same height including the bubble border", () => {
  const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8");
  const tap = Number(css.match(/--tap: (\d+)px/)![1]);
  const border = Number(css.match(/\.chat-log \.steps-line\.live, \.live-line\.typing \{[^}]*border: (\d+)px/)![1]);
  // With border-box, only a border outside the element with min-height adds to the row.
  const rules = css.matchAll(/\.chat-log \.steps-line\.live > summary, (\.live-line\.typing[^{]*)\{[^}]*min-height: ([^;]+)/g);
  const heights = Array.from(rules, ([, typing, min]) => {
    const target = min === "var(--tap)" ? tap : parseFloat(min);
    const thinking = target + (typing.trim().endsWith("> [data-live-line]") ? 2 * border : 0);
    return { thinking, step: target + 2 * border };
  });
  expect(heights).toHaveLength(2);
  for (const { thinking, step } of heights) expect(thinking).toBe(step);
  const turns = readFileSync(new URL("./ConvTurn.tsx", import.meta.url), "utf8");
  expect(turns).toMatch(/live-line typing[^>]*>\s*<div data-live-line/);
});
