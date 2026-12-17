import { expect, test } from "bun:test";
import { addedByText, entryTitle, freeName, groupEntries, isNew } from "./galleryText";

test("a taken name gets -2, -3 (as the server)", () => {
  expect(freeName("designer", [])).toBe("designer");
  expect(freeName("designer", ["designer"])).toBe("designer-2");
  expect(freeName("designer", ["designer", "designer-2"])).toBe("designer-3");
  expect(freeName("main", [])).toBe("main-2");
});

test("entries sit under plain headings, unknown ones under More", () => {
  const g = groupEntries([{ name: "designer" }, { name: "qa" }, { name: "reviewer" }, { name: "odd-one" }]);
  expect(g.map((x) => [x.title, x.entries.map((e) => e.name)])).toEqual([["Review", ["reviewer", "qa"]], ["Build and design", ["designer"]], ["More", ["odd-one"]]]);
  expect(entryTitle("qa")).toBe("QA tester");
  expect(entryTitle("a11y-tester")).toBe("A11y tester");
  expect(entryTitle("senior-qa")).toBe("Senior QA");
});

test("a row says who added it, and New for a week", () => {
  expect(addedByText("review")).toBe("Added by a review");
  const now = Date.parse("2026-12-16T12:00:00Z");
  expect(isNew({ addedBy: "review", addedAt: "2026-12-15T12:00:00Z" }, now)).toBe(true);
  expect(isNew({ addedBy: "review", addedAt: "2026-12-01T12:00:00Z" }, now)).toBe(false);
  expect(isNew({ addedBy: null, addedAt: null }, now)).toBe(false);
});
