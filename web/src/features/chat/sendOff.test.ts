import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("Send with words in the box is grey while it can't be pressed, as with an empty box", () => {
  const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8");
  const rule = (selector: string) => css.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
  const off = rule(".go-btn.send.ready:disabled");
  for (const look of ["background: var(--surface-2)", "color: var(--muted)"]) {
    expect(rule(".go-btn")).toContain(look);
    expect(off).toContain(look);
  }
});
