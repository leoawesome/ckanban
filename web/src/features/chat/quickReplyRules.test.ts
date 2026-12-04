import { describe, expect, test } from "bun:test";
import { quickReplies, secondsLeft } from "./quickReplyRules";

const base = { replies: ["ok send", "Make it shorter"], later: [] as string[], busy: false, old: false };

describe("quickReplies", () => {
  test("shows the replies on an ended turn with nothing newer", () => {
    expect(quickReplies(base)).toEqual(["ok send", "Make it shorter"]);
    // Claude's own steps after the text still count as the same turn.
    expect(quickReplies({ ...base, later: ["claude", "claude"] })).toEqual(["ok send", "Make it shorter"]);
  });
  test("hides while Claude works or something of the user's is on its way", () => {
    expect(quickReplies({ ...base, busy: true })).toEqual([]);
  });
  test("hides once anyone else spoke after the message", () => {
    expect(quickReplies({ ...base, later: ["user"] })).toEqual([]);
    expect(quickReplies({ ...base, later: ["claude", "board"] })).toEqual([]);
    expect(quickReplies({ ...base, later: ["peer:t_1"] })).toEqual([]);
  });
  test("none for old messages, copied history or a message without suggestions", () => {
    expect(quickReplies({ ...base, old: true })).toEqual([]);
    expect(quickReplies({ ...base, replies: undefined })).toEqual([]);
    expect(quickReplies({ ...base, replies: [] })).toEqual([]);
  });
  test("never more than three", () => {
    expect(quickReplies({ ...base, replies: ["a", "b", "c", "d"] })).toEqual(["a", "b", "c"]);
  });
});

describe("secondsLeft", () => {
  test("rounds up and stops at zero", () => {
    expect(secondsLeft(5000, 0)).toBe(5);
    expect(secondsLeft(5000, 100)).toBe(5);
    expect(secondsLeft(5000, 4100)).toBe(1);
    expect(secondsLeft(5000, 6000)).toBe(0);
  });
});
