import { describe, expect, test } from "bun:test";
import { listHead, moreText } from "./runSteps";

describe("run steps", () => {
  test("list heading and the line under a cut list", () => {
    expect(listHead("Changed", 3)).toBe("Changed (3)");
    expect(listHead("Read", 1200)).toBe("Read (1,200)");
    expect(moreText(190, 150)).toBe("and 40 more");
    expect(moreText(3, 3)).toBeNull();
  });
});
