import { describe, expect, test } from "bun:test";
import { aiFromTwinHandle, bothFoundParts, cantRunWhy, isNone, partLabel, twinChoices, twinHint, twinNote, type TwinAiLike, type TwinSeatLike } from "./twinText";

const AIS: TwinAiLike[] = [
  { id: "claude", canRun: true, why: null },
  { id: "codex", canRun: true, why: null },
  { id: "gemini", canRun: false, ready: false, why: "Gemini isn't signed in." },
  { id: "grok", canRun: false, ready: true, why: null, atLimit: true, resetAt: "2026-12-16T16:00:00Z" },
];
const clock = () => "16:00";
const seat = (x: Partial<TwinSeatLike> = {}): TwinSeatLike => ({
  handle: "reviewer", kind: "agent", provider: "claude",
  ai: { saved: { provider: "claude" } }, twin: { of: null, can: true, why: null, seated: [] }, ...x,
});

describe("twinChoices", () => {
  test("names the first other AI that can run, the rest greyed with why", () => {
    const c = twinChoices(seat(), AIS, [], clock)!;
    expect(c.first).toEqual({ id: "codex", name: "Codex", can: true, why: null });
    expect(c.rest).toEqual([
      { id: "gemini", name: "Gemini", can: false, why: "not signed in" },
      { id: "grok", name: "Grok", can: false, why: "at its limit till 16:00" },
    ]);
    expect(c.added).toEqual([]);
  });
  test("skips the seat's own AI and the AIs its twins already use", () => {
    const p = seat({ ai: { saved: { provider: "codex" } }, provider: "codex", twin: { of: null, can: true, why: null, seated: ["claude"] } });
    const twin = seat({ handle: "reviewer-claude", twinOf: "reviewer" });
    const c = twinChoices(p, AIS, [p, twin], clock)!;
    expect(c.first).toBeNull();
    expect(c.rest[0]).toEqual({ id: "claude", name: "Claude", can: false, why: "already at the table" });
    expect(c.added).toEqual(["reviewer-claude"]);
  });
  test("with a twin at the table the next AI that can run is still in the list", () => {
    const ais: TwinAiLike[] = AIS.map((a) => (a.id === "gemini" ? { ...a, canRun: true, why: null } : a));
    const p = seat({ twin: { of: null, can: true, why: null, seated: ["codex"] } });
    const c = twinChoices(p, ais, [p, seat({ handle: "reviewer-codex", twinOf: "reviewer" })], clock)!;
    expect(c.all.map((o) => [o.id, o.can, o.why])).toEqual([
      ["codex", false, "already at the table"], ["gemini", true, null], ["grok", false, "at its limit till 16:00"],
    ]);
  });
  test("Claude can't be picked once the huddle's Claude budget is spent", () => {
    const p = seat({ ai: { saved: { provider: "codex" } }, provider: "codex" });
    expect(twinChoices(p, AIS, [p], clock)!.first?.id).toBe("claude");
    const c = twinChoices(p, AIS, [p], clock, true)!;
    expect(c.first).toBeNull();
    expect(c.rest[0]).toEqual({ id: "claude", name: "Claude", can: false, why: "this huddle's Claude budget is spent" });
  });
  test("nothing for a seat the server refuses, a twin, @main or a person", () => {
    expect(twinChoices(seat({ twin: { of: null, can: false, why: "one-off", seated: [] } }), AIS, [])).toBeNull();
    expect(twinChoices(seat({ twinOf: "x", twin: { of: "x", can: false, why: null, seated: [] } }), AIS, [])).toBeNull();
    expect(twinChoices(seat({ kind: "ticket-main" }), AIS, [])).toBeNull();
    expect(twinChoices(seat({ twin: null }), AIS, [])).toBeNull();
  });
  test("an older server without the gallery list offers nothing to tap", () => {
    expect(twinChoices(seat(), null, [])!.first).toBeNull();
  });
});

test("cantRunWhy words", () => {
  expect(cantRunWhy({ id: "codex", canRun: false, why: "Codex isn't installed." })).toBe("not installed");
  expect(cantRunWhy({ id: "codex", canRun: false, why: null, atLimit: true, resetAt: null })).toBe("at its limit");
  expect(cantRunWhy({ id: "codex", canRun: false, why: "Something else." })).toBe("Something else");
});

test("twin words", () => {
  expect(twinNote("reviewer")).toBe("twin of @reviewer");
  expect(twinNote(null)).toBeNull();
  expect(twinHint("reviewer", "codex")).toBe("Adds @reviewer-codex: same prompt, on Codex. Saved on your Team and reused next time. Runs on your Codex plan, not dollars.");
  expect(twinHint("reviewer", "claude")).toContain("counts in this huddle's budget");
  expect(aiFromTwinHandle("reviewer-codex")).toBe("codex");
  expect(aiFromTwinHandle("reviewer-codex-2")).toBe("codex");
  expect(aiFromTwinHandle("reviewer")).toBeNull();
});

describe("bothFoundParts", () => {
  test("a summary without twin headings is left alone", () => {
    expect(bothFoundParts("## Findings\n- [MUST] a\n### Notes\nx")).toBeNull();
  });
  test("splits the fixed headings and keeps the text around them", () => {
    const md = [
      "Two reviewers on two AIs.", "", "### Both found: @reviewer and @reviewer-codex", "- [MUST] src/a.ts:12 - off by one",
      "### Only @reviewer", "- [SHOULD] label", "### Only @Reviewer-Codex", "None.", "## Next", "Land it.",
    ].join("\n");
    const parts = bothFoundParts(md)!;
    expect(parts.map((p) => p.kind)).toEqual(["md", "both", "only", "only", "md"]);
    expect(parts[0].text).toBe("Two reviewers on two AIs.");
    expect(parts[1]).toEqual({ kind: "both", who: ["reviewer", "reviewer-codex"], text: "- [MUST] src/a.ts:12 - off by one" });
    expect(parts[3]).toEqual({ kind: "only", who: ["reviewer-codex"], text: "None." });
    expect(parts[4].text).toBe("## Next\nLand it.");
    expect(isNone(parts[3].text)).toBe(true);
    expect(partLabel(parts[3] as any)).toBe("Only @reviewer-codex");
    expect(partLabel(parts[1] as any)).toBe("Both found");
  });
  test("a heading inside a code block is not a part", () => {
    expect(bothFoundParts("```\n### Only @x\n```")).toBeNull();
  });
  test("a level-4 heading stays inside its part", () => {
    const parts = bothFoundParts("### Only @qa\n#### detail\n- a")!;
    expect(parts).toEqual([{ kind: "only", who: ["qa"], text: "#### detail\n- a" }]);
  });
});
