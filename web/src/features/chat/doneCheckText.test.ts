import { describe, expect, test } from "bun:test";
import { checkTitle, checkTone } from "./doneCheckText";

describe("done check card text", () => {
  test("each state reads as the design says", () => {
    expect(checkTitle({ state: "passed", try: 1 }, false)).toBe("The check passed.");
    expect(checkTitle({ state: "passed", try: 2 }, false)).toBe("The check passed on try 2.");
    expect(checkTitle({ state: "failed", try: 1 }, false)).toBe("The check failed (try 1 of 2). Your teammate is fixing it.");
    expect(checkTitle({ state: "gaveUp", try: 2 }, false)).toBe("The check failed twice, so the ticket came back to you.");
    expect(checkTitle({ state: "skipped" }, false)).toBe("Done check skipped for this ticket.");
  });

  test("a running check is live only while the ticket runs", () => {
    expect(checkTone({ state: "running" }, true)).toBe("warn");
    expect(checkTone({ state: "running" }, false)).toBe("plain");
    expect(checkTitle({ state: "running" }, false)).toContain("cut off");
  });
});
