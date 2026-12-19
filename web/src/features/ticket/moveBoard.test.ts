import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Select portals its options outside the dialog, so both surfaces need wrapping.
test("Move keeps distinguishing board suffixes visible even before opening the picker", () => {
  const drawer = readFileSync(import.meta.dir + "/TicketDrawer.tsx", "utf8");
  const css = readFileSync(import.meta.dir + "/../../app/styles.css", "utf8");
  const picker = drawer.match(/<Select ariaLabel="Board to move to"[^>]+/)?.[0];
  expect(picker).toContain('className="block move-board"');
  expect(picker).toContain('menuClassName="ticket-options"');
  for (const selector of [".move-board .select-value", ".ticket-options .select-item"]) {
    const rule = css.split(selector)[1]?.split("}")[0];
    expect(rule).toContain("white-space: normal");
    expect(rule).toContain("overflow-wrap: anywhere");
  }
});
