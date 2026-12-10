import { describe, expect, test } from "bun:test";
import { buttonLabel, buttonSnippets } from "./snippetButtons";

const s = (name: string, button?: boolean) => ({ name, button });

describe("saved prompt buttons", () => {
  test("only snippets switched on, in the list's order; older ones without the field stay off", () => {
    expect(buttonSnippets([s("continue", true), s("short"), s("land-it", true), s("old", false)]).map((x) => x.name)).toEqual(["continue", "land-it"]);
    expect(buttonSnippets(null)).toEqual([]);
  });
  test("the label reads the name with spaces", () => {
    expect(buttonLabel({ name: "run-the-tests" })).toBe("run the tests");
    expect(buttonLabel({ name: "continue" })).toBe("continue");
  });
});
