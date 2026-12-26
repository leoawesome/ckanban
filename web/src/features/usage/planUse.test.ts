import { expect, test } from "bun:test";
import { noUse, restWords, rowTitle, rowUnder, sessionDay } from "./planUse";

test("the day a session started", () => {
  const now = new Date(2026, 11, 27, 10).getTime();
  const on = (day: number, current = false) => sessionDay({ id: "s", current, start: new Date(2026, 11, day, 6).toISOString(), end: "", percent: 1, seenAt: "" }, now);
  expect([on(27, true), on(27), on(26), on(23)]).toEqual(["Now", "Today", "Yesterday", "Wed 23 Dec"]);
});

test("names what is in the last row, and only that", () => {
  expect(restWords(["dreaming", "alerts"])).toBe("Dreaming, alerts");
  expect(restWords([])).toBe("");
  // A newer board may name something this page doesn't know.
  expect(restWords(["alerts", "new" as never])).toBe("Alerts");
});

test("a row's name and line", () => {
  const names = ((id: string) => (id === "pip" ? "pip" : "")) as never;
  const r = { kind: "chatPage" as const, board: "b", boardName: "Bakery", id: "c", title: "Home", bot: "pip", percent: 1, working: false, parts: [] };
  expect(rowTitle(r, names)).toBe("Chat with pip");
  expect(rowTitle({ ...r, bot: "gone", title: "Old helper" }, names)).toBe("Chat with Old helper");
  const part = (own: boolean) => ({ id: "x", title: "x", percent: 1, working: false, own });
  expect(rowUnder({ ...r, parts: [part(true), part(false), part(false)] })).toBe("Bakery · 2 tasks");
});

test("a session without rows says whether nothing was used, or only elsewhere", () => {
  const s = { id: "s", current: false, start: "", end: "", percent: 0, seenAt: "" };
  expect(noUse({ ...s, current: true }, "Mac")).toBe("Nothing has used these 5 hours yet.");
  expect(noUse(s, "Mac")).toBe("Nothing used these 5 hours.");
  expect(noUse({ ...s, percent: 42 }, "Mac")).toBe("Nothing on this Mac used these 5 hours. The 42% came from another computer or the Claude app.");
});
