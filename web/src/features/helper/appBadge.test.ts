import { expect, test } from "bun:test";
import { showAppBadge, type BadgeNav } from "./appBadge";

const fake = () => {
  const calls: string[] = [];
  const nav: BadgeNav = {
    setAppBadge: async (n) => { calls.push(`set ${n}`); },
    clearAppBadge: async () => { calls.push("clear"); },
  };
  return { calls, nav };
};

test("the icon shows the needs-you number and clears at 0", () => {
  const { calls, nav } = fake();
  expect(showAppBadge(3, nav)).toBe("set");
  expect(showAppBadge(0, nav)).toBe("cleared");
  expect(calls).toEqual(["set 3", "clear"]);
});

test("nothing breaks where the browser has no badge or refuses it", async () => {
  expect(showAppBadge(2, {})).toBe("unsupported");
  expect(showAppBadge(0, {})).toBe("unsupported");
  const refuses: BadgeNav = { setAppBadge: () => Promise.reject(new Error("NotAllowedError")) };
  expect(showAppBadge(5, refuses)).toBe("set");
  const throws: BadgeNav = { setAppBadge: () => { throw new Error("no"); } };
  expect(showAppBadge(5, throws)).toBe("unsupported");
  // Without clearAppBadge, 0 goes through setAppBadge(0).
  const calls: number[] = [];
  expect(showAppBadge(0, { setAppBadge: async (n) => { calls.push(n!); } })).toBe("cleared");
  expect(calls).toEqual([0]);
});
