import { expect, test } from "bun:test";
import { quietText } from "./agentQuiet";

test("a running helper shows how long since its last step once it has been quiet a minute", () => {
  const at = "2026-12-22T00:00:00Z";
  const t = new Date(at).getTime();
  expect(quietText(at, t + 59_000)).toBeNull();
  expect(quietText(at, t + 4 * 60_000 + 30_000)).toBe("last step 4m ago");
  expect(quietText(at, t + 75 * 60_000)).toBe("last step 1h 15m ago");
  expect(quietText("not a time", t)).toBeNull();
});
