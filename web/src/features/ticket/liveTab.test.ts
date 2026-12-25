import { describe, expect, test } from "bun:test";
import { emptyPage, liveEvery, liveLine, nextAsk, shortAddress } from "./liveTab";

describe("live tab picture", () => {
  test("refreshes every 3 s on desktop, 5 s on phone", () => {
    expect(liveEvery(false)).toBe(3);
    expect(liveEvery(true)).toBe(5);
  });

  test("enlarged: every 1 s on desktop, 2 s on phone", () => {
    expect(liveEvery(false, true)).toBe(1);
    expect(liveEvery(true, true)).toBe(2);
  });

  test("the time a picture took counts, but a slow browser gets a rest", () => {
    expect(nextAsk(1, 100)).toBe(900);
    expect(nextAsk(1, 5000)).toBe(500);
    expect(nextAsk(3, 60)).toBe(2940);
  });

  test("short address", () => {
    expect(shortAddress("https://www.notion.so/Q4-report")).toBe("notion.so/Q4-report");
    expect(shortAddress("http://localhost:3000/")).toBe("localhost:3000");
    expect(shortAddress("about:blank")).toBe("about:blank");
    expect(shortAddress("data:text/html,<h1>x</h1>")).toBe("A page the task made itself");
    const long = shortAddress(`https://example.com/${"a".repeat(300)}`);
    expect(long.length).toBe(120);
    expect(long.endsWith("…")).toBe(true);
  });

  test("empty tabs", () => {
    expect(emptyPage("about:blank")).toBe(true);
    expect(emptyPage("")).toBe(true);
    expect(emptyPage("chrome://newtab/")).toBe(true);
    expect(emptyPage("https://example.com")).toBe(false);
  });

  test("live while pictures keep coming, then the age of the last one", () => {
    expect(liveLine(10_000, 13_400, 3)).toEqual({ live: true, text: "live · 3 s ago" });
    expect(liveLine(10_000, 19_000, 3)).toEqual({ live: true, text: "live · 9 s ago" });
    expect(liveLine(10_000, 20_000, 3)).toEqual({ live: false, text: "last picture 10 s ago" });
    expect(liveLine(10_000, 20_000, 5)).toEqual({ live: true, text: "live · 10 s ago" });
    // Enlarged: one page that takes 5 s to answer isn't an old picture yet.
    expect(liveLine(10_000, 16_000, 1)).toEqual({ live: true, text: "live · 6 s ago" });
    expect(liveLine(10_000, 17_000, 1)).toEqual({ live: false, text: "last picture 7 s ago" });
    expect(liveLine(10_000, 17_000, 2)).toEqual({ live: false, text: "last picture 7 s ago" });
    expect(liveLine(0, 130_000, 5)).toEqual({ live: false, text: "last picture 2 min ago" });
  });
});
