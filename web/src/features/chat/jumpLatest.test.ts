import { Window } from "happy-dom";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("ticket jump floats above the composer without reserving a row", () => {
  const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.chat-jump \{[^}]*position: relative;[^}]*height: 0;/);
  expect(css).toMatch(/\.chat-jump > \.jump-latest \{[^}]*position: absolute;[^}]*bottom: var\(--sp-/);
  const desktop = css.match(/\.jump-latest \{([^}]*)\}/)?.[1] ?? "";
  expect(desktop).toContain("height: 36px");
  expect(desktop).toContain("flex: none");
  expect(desktop).not.toMatch(/position:|margin-top:/);
  const phone = css.match(/@media \(max-width: 720px\) \{[^{}]*\.jump-latest \{([^}]*)\}/)?.[1] ?? "";
  expect(phone).toContain("min-width: var(--tap)");
  expect(phone).toContain("height: var(--tap)");
  expect(phone).not.toContain("margin-top:");
});

test("the waiting button floats without blocking the log beside it", () => {
  const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8");
  // happy-dom can match :has(+ .chat-over ...) even without the waiting child.
  // Guard the selector as well as the values that win in the cascade.
  expect(css).toMatch(/\.ticket-chat\.floats > \.chat-log\.chat-log:has\(\+ \.chat-over \.waiting-wrap:not\(\.chatp-waiting\)\)\s*\{/);
  const win = new Window({ width: 390 });
  const doc = win.document;
  doc.head.appendChild(doc.createElement("style")).textContent = css;
  doc.body.innerHTML = `
    <div class="panel-main"><div class="chat ticket-chat floats" style="--under: 60px">
      <div class="chat-log"></div>
      <div class="chat-over"><div class="chat-jump">
        <div class="waiting-wrap"><button class="waiting-btn"></button></div>
      </div></div>
    </div></div>`;
  const style = (selector: string) => win.getComputedStyle(doc.querySelector(selector)!);
  const wrap = style(".waiting-wrap");
  expect(wrap.position).toBe("absolute");
  expect(wrap.pointerEvents).toBe("none");
  expect(style(".waiting-btn").pointerEvents).toBe("auto");

  const tap = parseFloat(style(":root").getPropertyValue("--tap"));
  const log = style(".chat-log");
  for (const property of ["padding-bottom", "scroll-padding-bottom"]) {
    const value = log.getPropertyValue(property);
    // happy-dom resolves the variables but leaves calc() as a sum of pixel lengths.
    expect(value).toMatch(/^calc\(60px(\s*\+\s*[\d.]+px)+\)$/);
    const total = Array.from(value.matchAll(/([\d.]+)px/g)).reduce((sum, m) => sum + Number(m[1]), 0);
    expect(total).toBeGreaterThanOrEqual(60 + tap);
  }
});
