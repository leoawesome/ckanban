import { describe, expect, test } from "bun:test";
import type { HuddleMessage } from "../../lib/api";
import { readPosition, groupDots, KICK_OFF, NO_TAG, oneLine, showsPerson, threadsOf, timelineOf } from "./huddleViewData";

let seq = 0;
const msg = (from: string, mentions: string[], text = "hi", min = seq, kind: HuddleMessage["kind"] = "message"): HuddleMessage => ({
  id: `m${++seq}`, seq, ts: new Date(Date.UTC(2026, 11, 18, 8, 30 + min)).toISOString(), from, text, mentions, kind,
});

describe("threadsOf", () => {
  test("groups by pair in either direction, @all under Kick-off, untagged apart, system lines left out", () => {
    seq = 0;
    const ms = [
      msg("main", ["all"], "Goal", 1),
      msg("ux-critic", ["main"], "a", 6),
      msg("designer", ["product"], "b", 8),
      msg("main", ["ux-critic"], "c", 9),
      msg("system", [], "@qa joined", 10, "system"),
      msg("qa", [], "note to self", 11),
      msg("product", ["designer", "qa"], "d", 12),
    ];
    const t = threadsOf(ms);
    expect(t.map((x) => x.label)).toEqual([KICK_OFF, "@main ↔ @ux-critic", "@designer ↔ @product", NO_TAG]);
    expect(t[1].messages.map((m) => m.text)).toEqual(["a", "c"]);
    expect(t[2].messages.map((m) => m.text)).toEqual(["b", "d"]);
  });

  test("a self-tag does not make a pair", () => {
    seq = 0;
    expect(threadsOf([msg("qa", ["qa"], "me")])[0].label).toBe(NO_TAG);
  });
});

describe("showsPerson", () => {
  test("keeps what they wrote or what tags them, not what only tags @all", () => {
    seq = 0;
    expect(showsPerson(msg("qa", []), "qa")).toBe(true);
    expect(showsPerson(msg("main", ["qa"]), "qa")).toBe(true);
    expect(showsPerson(msg("main", ["all"]), "qa")).toBe(false);
    expect(showsPerson(msg("main", ["designer"]), "qa")).toBe(false);
  });

  test("a system line counts when it names them, as a whole handle", () => {
    seq = 0;
    expect(showsPerson(msg("system", [], "@qa joined", 0, "system"), "qa")).toBe(true);
    expect(showsPerson(msg("system", [], "@qa-lead joined", 0, "system"), "qa")).toBe(false);
  });
});

describe("timelineOf", () => {
  test("one lane per person: dots for what they wrote and smaller ones for tags, placed by time", () => {
    seq = 0;
    const ms = [msg("main", ["all"], "go", 0), msg("qa", ["main"], "x", 5), msg("main", ["qa"], "y", 10)];
    const t = timelineOf(ms, ["main", "qa", "designer"]);
    expect(t.lanes.map((l) => l.handle)).toEqual(["main", "qa", "designer"]);
    expect(t.lanes[0].wrote.map((d) => d.at)).toEqual([0, 100]);
    expect(t.lanes[0].tagged.map((d) => d.at)).toEqual([50]);
    expect(t.lanes[1].wrote.map((d) => d.at)).toEqual([50]);
    expect(t.lanes[1].tagged.map((d) => d.at)).toEqual([100]);
    expect(t.lanes[2].wrote).toEqual([]);
  });

  test("a single message sits in the middle", () => {
    seq = 0;
    expect(timelineOf([msg("qa", [])], ["qa"]).lanes[0].wrote[0].at).toBe(50);
  });
});

test("oneLine flattens markdown and cuts long text", () => {
  expect(oneLine("**Bold** `code`\nnext [link](http://x)")).toBe("Bold code next link");
  expect(oneLine("a".repeat(20), 10)).toBe(`${"a".repeat(9)}…`);
});

describe("groupDots", () => {
  test("folds dots closer than the gap into the first one's place", () => {
    seq = 0;
    const d = (at: number) => ({ m: msg("qa", []), at });
    const g = groupDots([d(0), d(3), d(50), d(5), d(99)], 4);
    expect(g.map((x) => [x.at, x.dots.length])).toEqual([[0, 2], [5, 1], [50, 1], [99, 1]]);
  });
});

test("a delayed scroll from a hidden log cannot replace the reading position", () => {
  const box = { hidden: false, scrollTop: 800, scrollHeight: 3000, clientHeight: 500 };
  expect(readPosition(box)).toEqual({ top: 800, stick: false });
  expect(readPosition({ hidden: true, scrollTop: 0, scrollHeight: 0, clientHeight: 0 })).toBeNull();
  expect(readPosition({ ...box, scrollTop: 2490 })).toEqual({ top: 2490, stick: true });
});

test("a scroll from the previous size cannot unpin the newest message before the resize observer runs", () => {
  const box = { hidden: false, scrollTop: 321, scrollHeight: 546, clientHeight: 123 };
  expect(readPosition(box, 188)).toBeNull();
  expect(readPosition(box, 123)).toEqual({ top: 321, stick: false });
});
