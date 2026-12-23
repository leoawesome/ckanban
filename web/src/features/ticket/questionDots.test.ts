import { expect, test } from "bun:test";

const css = (await Bun.file(new URL("../../app/styles.css", import.meta.url)).text()).replace(/\/\*[\s\S]*?\*\//g, "");
const rules = (selector: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, s]) => s.trim() === selector).map(([, , body]) => body);

// The step's button is a 24px tap area around an 8px dot: painted itself, an answered step was a grey square.
test("an answered step of a questions form colours its dot, never the button around it", () => {
  expect(rules(".qstep.done").join()).not.toContain("background");
  expect(rules(".qstep").at(-1)).toContain("background: none");
  expect(rules(".qstep.done .qstep-dot")[0]).toContain("background: color-mix");
});
