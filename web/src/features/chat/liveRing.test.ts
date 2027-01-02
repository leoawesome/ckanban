import { Window } from "happy-dom";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("the spinning ticket avatar fits inside the phone log even at 45 degrees", () => {
  const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8");
  const win = new Window({ width: 390 });
  const doc = win.document;
  doc.head.appendChild(doc.createElement("style")).textContent = css;
  // Omit the overlay so the waiting-button :has() rule cannot contribute any padding.
  doc.body.innerHTML = `
    <div class="panel-main"><div class="chat ticket-chat floats" style="--under: 60px">
      <div class="chat-log"><div class="turn"><span class="turn-av ringing"></span></div></div>
    </div></div>
    <div class="chatp-body"><div class="chat ticket-chat"><div class="chat-log"></div></div></div>`;
  const style = (selector: string) => win.getComputedStyle(doc.querySelector(selector)!);
  const face = parseFloat(style(".turn-av").width);
  const inset = Number(css.match(/\.turn-av\.ringing::after\s*\{[^}]*inset: -(\d+)px/)?.[1]);
  // The browser counts the rotated square's corners in scrollHeight even though the ring looks circular.
  const overhang = ((face + 2 * inset) * Math.SQRT2 - face) / 2;
  // In live chats the composer covers --under. Only the extra padding is clear.
  const live = style(".floats > .chat-log").paddingBottom;
  const extra = live.match(/^calc\(60px\s*\+\s*([\d.]+)px\)$/)?.[1];
  expect(Number(extra)).toBeGreaterThanOrEqual(overhang);
  expect(parseFloat(style(".chatp-body .chat-log").paddingBottom)).toBeGreaterThanOrEqual(overhang);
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
