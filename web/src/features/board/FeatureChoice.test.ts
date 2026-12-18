import { expect, test } from "bun:test";
import { plural } from "../team/teamText";

test("feature suggestion counts tickets in plain words", () => {
  expect(plural(1, "ticket")).toBe("1 ticket");
  expect(plural(3, "ticket")).toBe("3 tickets");
});

test("the feature chip never adds a new ticket to a feature by itself", async () => {
  // Must-not-break (U31): partOf is only set after the user taps Add or picks a feature; the default is "own".
  const src = await Bun.file(new URL("./FeatureChoice.tsx", import.meta.url)).text();
  expect(src).toContain('useState<FeatureChoiceValue>("own")');
  expect(src).not.toContain("useEffect");
});
