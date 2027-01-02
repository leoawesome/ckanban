import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const token = (name: string) => Number(css.match(new RegExp(`--z-${name}: (\\d+);`))![1]);
/** The layer a rule gives: a token, or a token and a small number. */
const layer = (selector: string) => {
  const rule = css.split("}").find((r) => r.includes("z-index") && r.split("{").at(-2)!.trim() === selector);
  const [, name, more] = rule?.match(/z-index: (?:calc\()?var\(--z-([a-z-]+)\)(?: \+ (\d+))?/) ?? [];
  return name ? token(name) + Number(more ?? 0) : null;
};

// A window opened inside a ticket is held in the ticket's layer, so the round faces lay over it (24 Dec 2026).
test("a ticket or panel holding an open window is over the faces, and under windows drawn outside it", () => {
  const faces = layer(".ai-stack")!, held = layer(":is(.drawer-wrap, .side-panels):has(.overlay:not([hidden]))")!;
  expect(layer(".drawer-wrap")!).toBeLessThan(faces);
  expect(held).toBeGreaterThan(faces);
  // The ticket comes after ⌘K in the page: in the same layer it would cover it.
  expect(held).toBeLessThan(token("modal"));
});

test("the open phone + menu takes taps above the chat's waiting button", () => {
  expect(layer(".chat-over > .chat-composer:has(.sheet-wrap)") ?? 0).toBeGreaterThan(layer(".chat-jump")!);
});
