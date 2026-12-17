import { expect, test } from "bun:test";
import { alertsMateWords, watchLineBare, watchLineWithTotal } from "./alertsMateText";

test("who watches the alerts, in words", () => {
  expect(alertsMateWords({ name: "scout", label: "Scout" })).toEqual({ name: "scout", who: "@scout", Who: "@scout" });
  expect(alertsMateWords(null)).toEqual({ name: null, who: "your teammate", Who: "Your teammate" });
});

test("the board's line with the Inbox's count, or none; other lines stay", () => {
  const on = "@scout is watching, checked 21:07, 16 wait on you";
  expect(watchLineWithTotal(on, 7)).toBe("@scout is watching, checked 21:07 · 7 need you on all boards");
  expect(watchLineWithTotal("Your teammate is watching, not checked yet, nothing waits on you", 0)).toBe("Your teammate is watching, not checked yet · nothing needs you");
  expect(watchLineBare(on)).toBe("@scout is watching, checked 21:07");
  for (const l of ["Nobody watches your alerts: you get one notification per wait", "@scout can't watch now: no usage. You get each wait directly.", "@scout is watching, last try failed: timed out, again"]) {
    expect(watchLineWithTotal(l, 3)).toBe(l);
    expect(watchLineBare(l)).toBe(l);
  }
});
