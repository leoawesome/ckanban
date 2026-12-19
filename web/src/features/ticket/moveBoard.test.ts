import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Select portals its options outside the dialog, so both surfaces need wrapping.
test("Move keeps distinguishing board suffixes visible even before opening the picker", () => {
  const drawer = readFileSync(import.meta.dir + "/MoveBoardDialog.tsx", "utf8");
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

test("Move requires a successful eligibility check before confirmation", () => {
  const drawer = readFileSync(import.meta.dir + "/MoveBoardDialog.tsx", "utf8");
  const dialog = drawer.match(/<ConfirmDialog title="Move to another board\?"[\s\S]*?<\/ConfirmDialog>/)?.[0];
  expect(dialog).toContain("confirmDisabled={!canMove}");
  expect(dialog).toContain("if (!canMove) return");
  expect(dialog).toContain('role="status"');
});

test("Move gives Retry, Cancel, confirmation and the picker phone tap targets", () => {
  const css = readFileSync(import.meta.dir + "/../../app/styles.css", "utf8");
  expect(css).toMatch(/\.move-confirm button\s*\{[^}]*min-height: var\(--tap\)/);
});
