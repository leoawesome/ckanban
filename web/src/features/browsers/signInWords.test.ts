import { expect, test } from "bun:test";
import { queuedLine, signInWords } from "./signInWords";

const p = { browserName: "Rocketbots", siteName: "buildkite.com", windowSite: null, busyWith: [] };
const words = (x: object, done = false) => signInWords({ ...p, ...x }, "Mac", "2 min", done);

test("each state of a task's sign-in says what happens and what the window does", () => {
  expect(words({})).toMatchObject({ stage: "need", title: "Sign in to buildkite.com", text: "The task needs your login in the Rocketbots browser. It carries on when you close the window.", meta: "Waiting 2 min. The task stops by itself after 30 min." });
  expect(words({ window: "queued", busyWith: ["Update AWS cost report"] })).toMatchObject({ stage: "queued", tone: "warn", text: "The window opens on your Mac when “Update AWS cost report” is done with this browser. Or open it now: that work then waits until you close the window." });
  expect(words({ window: "open", windowSite: "buildkite.com" })).toMatchObject({ stage: "open", tone: "info", title: "Sign in, then close the window", text: "buildkite.com is open on your Mac. Closing its window sends the task on its way." });
  expect(words({ window: "closing" }).stage).toBe("closing");
  expect(words({ again: true })).toMatchObject({ stage: "again", title: "buildkite.com is still signed out" });
  expect(words({ again: true, window: "open" }).stage).toBe("open");
  expect(words({}, true)).toMatchObject({ stage: "done", tone: "ok", title: "The task is carrying on" });
});

test("a window opened for another task's site says to sign in there too", () => {
  expect(words({ window: "open", windowSite: "linear.app" }).text).toContain("at linear.app. Sign in to buildkite.com there too.");
});

test("a queued window names every task it waits for", () => {
  expect(queuedLine(["A", "B", "C"], "Mac")).toBe("The window opens on your Mac when “A”, “B” and “C” are done with this browser. Or open it now: that work then waits until you close the window.");
  expect(queuedLine([], "Mac")).toBe("The window opens on your Mac when the task using it is done with this browser. Or open it now: that work then waits until you close the window.");
});

test("inside the app no window is named", () => {
  expect(words({ inApp: true }).text).toBe("The task needs your login in the Rocketbots browser. It carries on when you are signed in.");
  expect(words({ inApp: true, windowInApp: true, window: "open", windowSite: "buildkite.com" })).toMatchObject({ stage: "open", title: "Sign in to buildkite.com", text: "The sign-in is open inside the app. Closing it sends the task on its way." });
  // Its Chrome window, from the sign-in's own button.
  expect(words({ inApp: true, window: "open", windowSite: "buildkite.com" }).text).toContain("is open on your Mac");
});
