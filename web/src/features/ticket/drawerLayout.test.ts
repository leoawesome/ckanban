import { expect, test } from "bun:test";

const css = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();

const stacked = css.match(/@media [^{]*900px[^{]*\{\s*\.panel-body \{[\s\S]*?\n\}/)![0];

test("stacked drawer gives the whole row to chat when details close", () => {
  expect(stacked).toMatch(/\.panel-body\.details-closed > \.panel-details\s*\{[^}]*display: none/);
  expect(stacked).toMatch(/\.panel-body\.details-closed\s*\{[^}]*grid-template-rows: minmax\(0, 1fr\)/);
});

test("phone details targets keep their tap size even with a fine pointer", () => {
  const phone = css.split("@media (max-width: 720px) {").slice(1).map(block => block.split("\n}")[0]).join("\n");
  const targets = [...phone.matchAll(/([^{}]+)\{[^{}]*min-height: var\(--tap\)/g)].map(m => m[1]).join("\n");
  for (const selector of [".brief-toggle", ".tag-add", ".desc-edit .form-actions .btn", ".action-stack > .btn"]) {
    expect(targets.includes(".panel-ticket " + selector)).toBe(true);
  }
});

test("short landscape windows keep the sidebar beside the composer", () => {
  expect(stacked).toContain("(height > 500px)");
});

test("short viewports scroll long overrides before they push the next action out of view", () => {
  expect(css).toMatch(/\.ticket-overrides\s*\{[^}]*overflow-y: auto/);
  expect(css).toMatch(/\.ticket-footer \.action-stack\s*\{[^}]*flex: none/);
});

test("narrow desktops leave the drawer's backdrop clear for floating chats", () => {
  expect(css.includes("@media (max-width: 900px) {\n  .panel { width: 100% !important; }")).toBe(false);
});

test("automation script disclosure has a full tap target on phones", () => {
  const phone = css.split("@media (max-width: 720px) {").slice(1).map(block => block.split("\n}")[0]).join("\n");
  expect(/\.auto-card \.link-btn\s*\{[^}]*min-height: var\(--tap\)/.test(phone)).toBe(true);
});

test("only the ticket panel puts its main part before the details: a task's panel keeps its title bar on top", async () => {
  const css = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
  const moved = [...css.matchAll(/^\s*([^{}\n]*\.panel-main)\s*\{[^}]*\border:/gm)].map((m) => m[1]);
  expect(moved).toEqual([".panel-body > .panel-main", ".panel-body > .panel-main"]);
});
