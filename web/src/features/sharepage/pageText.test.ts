import { expect, test } from "bun:test";
import type { ShareMessage } from "../../lib/api/types/share";
import { endedText, kindName, keyRefused, keysSaved, keyTaken, nameProblem, noteFor, passesOn, ownerDecides, secretOf, splitFiles, stateNow, taskState, titleOf } from "./pageText";

test("only a whole secret counts", () => {
  const s = "Ab_-".repeat(10) + "xyz";
  expect(secretOf(`#${s}`)).toBe(s);
  for (const h of ["", "#", s, `#${s}x`, `#${s.slice(1)}`, `#${s.slice(1)}!`]) expect(secretOf(h)).toBeNull();
});

test("every reason a share ended has its words, and an unknown one still says it closed", () => {
  const whys = ["done", "left", "removed", "quiet", "deleted", "stopped"] as const;
  expect(new Set(whys.map((w) => endedText(w, "Leo").text)).size).toBe(whys.length);
  expect(endedText("done", "Leo")).toEqual({ title: "This ticket is finished", text: "Leo marked it done, so this link has closed. If something is still missing, ask Leo for a new link." });
  // Told to nobody in particular: no name.
  expect(endedText(null, null)).toEqual({ title: "This link has closed", text: "Ask the person who shared it for a new link." });
});

test("the badge says what the ticket does now", () => {
  expect(stateNow({ status: "in_progress", running: {} }).text).toBe("Running");
  expect(stateNow({ status: "review", outcome: "done" }).text).toBe("Ready for review");
  expect(stateNow({ status: "planning", attention: { kind: "question", label: "x" } }).text).toBe("Has a question");
  expect(stateNow({ status: "review", outcome: "failed" }).tone).toBe("failed");
  expect(taskState({ status: "backlog" }).text).toBe("Waiting");
  expect(taskState({ status: "ready" }).text).toBe("Working");
  expect(kindName("with_you", "Leo")).toBe("With Leo");
});

const m = (more: Partial<ShareMessage>): ShareMessage => ({ id: "m", at: "2026-12-25T10:00:00.000Z", version: 1, from: "p1", name: "Maya", color: 0, text: "x", files: [], to: "ai", state: "waiting", ...more });
test("under the reader's own message: where it is now", () => {
  const says = (more: Partial<ShareMessage>) => noteFor(m(more), "Leo", "@pip", (i) => i.slice(11, 16)).text;
  expect(says({})).toBe("Waiting for Leo");
  expect(says({ alertedAt: "2026-12-25T10:01:00Z" })).toBe("Waiting for Leo, alerted at 10:01");
  expect(says({ alertsAt: "2026-12-26T08:00:00Z" })).toBe("Waiting for Leo. The alert comes at 08:00");
  expect(says({ alertedAt: "2026-12-25T10:01:00Z", remindedAt: "2026-12-25T10:20:00Z" })).toBe("Waiting for Leo, reminded at 10:20");
  expect([says({ state: "counting" }), says({ state: "sent" })]).toEqual(["Sent to @pip", "Sent to @pip"]);
  expect(says({ state: "sent", sentText: "y" })).toBe("Leo changed it and passed it on to @pip");
  expect(says({ state: "skipped" })).toBe("Leo didn't pass it on");
  expect(says({ state: "direct", to: "owner" })).toBe("Only for Leo");
});

test("someone whose messages are checked reads Sent or Waiting, never why", () => {
  const says = (more: Partial<ShareMessage>) => noteFor(m({ check: { state: "ask", why: "it asks to delete orders" }, ...more }), "Leo", "@pip", (i) => i).text;
  expect([says({}), says({ state: "counting" }), says({ state: "sent" })]).toEqual(["Waiting for Leo", "Sent to @pip", "Sent to @pip"]);
  expect([passesOn(true, "Leo", "@pip"), passesOn(false, "Leo", "@pip")]).toEqual(["your messages go to @pip after a check", "Leo passes your messages on to @pip"]);
});

test("a key box says where the key is and who can change it", () => {
  expect(keysSaved(["A_KEY"], "Leo", "@pip")).toBe("A_KEY is saved on Leo's computer. @pip is carrying on.");
  expect(keysSaved(["A_KEY", "B_KEY"], "Leo", "@pip")).toBe("A_KEY and B_KEY are saved on Leo's computer. @pip is carrying on.");
  expect([keyTaken("A_KEY", "Leo"), keyRefused("PATH", "@pip", "Leo")]).toEqual(["Leo already has a key called A_KEY. Only Leo can change it.", "@pip needs PATH. Leo has to do this."]);
});

test("a card only the owner can answer is one line that says so", () => {
  for (const c of ["keys", "connect", "proposal", "huddle", "branch", "anything new"]) expect(ownerDecides(c, "@pip", "Leo")).toContain("Leo");
});

test("files leave the text and keep their names; only the board's own files count", () => {
  expect(splitFiles("Look\n\n![Pasted](/api/attachments/ab.png)\n[menu (new).pdf](/api/attachments/cd.pdf)")).toEqual({ text: "Look", files: ["/api/attachments/ab.png", "/api/attachments/cd.pdf?name=menu%20(new).pdf"] });
  expect(splitFiles(" see [x](https://evil.example/a.png) ")).toEqual({ text: "see [x](https://evil.example/a.png)", files: [] });
});

test("a name is asked for; the tab counts new words only once the ticket shows", () => {
  expect(nameProblem("  ", "Leo")).toContain("Leo");
  expect(nameProblem("Maya", "Leo")).toBeNull();
  expect([titleOf("Cart", 2), titleOf("Cart", 0), titleOf(null, 3)]).toEqual(["(2) Cart", "Cart", "ckanban"]);
});
