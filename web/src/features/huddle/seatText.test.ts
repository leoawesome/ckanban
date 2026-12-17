import { describe, expect, test } from "bun:test";
import { capCounts, costSplit, resolveSeat, seatChoices, seatSheetNote } from "./seatText";
import { handleName } from "../../lib/handleName";
import type { RunsOnAi } from "../team/runsOn";

const ai = (id: RunsOnAi["id"], over: Partial<RunsOnAi> = {}): RunsOnAi => ({
  id, canRun: true, ready: true, why: null, atLimit: false, resetAt: null, efforts: ["low", "medium", "high"],
  models: [{ id: `${id}-m`, label: `${id} M`, efforts: ["low", "medium", "high"], default: true, defaultEffort: "medium" } as never], ...over,
});
const clock = (iso: string) => iso.slice(11, 16);
const NOW = Date.parse("2026-12-16T14:00:00Z");
const entries = [{ name: "designer", provider: "claude" as const, model: null, effort: null }, { name: "qa", provider: "claude" as const, model: null, effort: null }];

describe("resolveSeat", () => {
  test("a teammate made from a gallery entry sits in its seat, in place of it", () => {
    const tm = [{ name: "pixel", provider: "codex" as const, model: null, effort: null, gallery: "designer", updatedAt: "2026-12-01" }];
    const s = resolveSeat({ preset: "designer" }, tm, entries, [ai("claude"), ai("codex")], null, clock, NOW);
    expect(s.kind).toBe("teammate");
    expect(s.handle).toBe("pixel");
    expect(s.inPlaceOf).toBe("designer");
    expect(s.now).toBe("codex");
    expect(handleName(s.inPlaceOf!)).toBe("Designer");
  });

  test("the pin wins over the edited-last teammate", () => {
    const tm = [
      { name: "pixel", provider: "codex" as const, model: null, effort: null, gallery: "designer", updatedAt: "2026-12-10" },
      { name: "ink", provider: "claude" as const, model: null, effort: null, gallery: "designer", updatedAt: "2026-12-01" },
    ];
    expect(seatChoices("designer", tm)).toEqual(["pixel", "ink"]);
    expect(resolveSeat({ preset: "designer", teammate: "ink" }, tm, entries, null, null, clock, NOW).handle).toBe("ink");
  });

  test("a gallery entry the board lacks joins on Start with the gallery's AI", () => {
    const s = resolveSeat({ preset: "qa" }, [], entries, [ai("claude")], null, clock, NOW);
    expect(s.kind).toBe("gallery");
    expect(s.saved?.provider).toBe("claude");
  });

  test("an AI at its limit warns once and names the stand-in for the rest of the huddle", () => {
    const tm = [{ name: "qa", provider: "codex" as const, model: null, effort: null }];
    const ais = [ai("claude"), ai("codex", { canRun: false, atLimit: true, resetAt: "2026-12-16T15:20:00Z" })];
    const s = resolveSeat({ preset: "qa" }, tm, entries, ais, null, clock, NOW);
    expect(s.warn).toBe("Codex at its limit till 15:20");
    expect(s.then).toBe("Claude · claude M for the rest of this huddle");
    expect(s.now).toBe("claude");
  });

  test("a hand-picked AI back within 30 minutes is waited for", () => {
    const tm = [{ name: "qa", provider: "codex" as const, model: null, effort: null }];
    const ais = [ai("claude"), ai("codex", { canRun: false, atLimit: true, resetAt: "2026-12-16T14:20:00Z" })];
    const s = resolveSeat({ preset: "qa" }, tm, entries, ais, null, clock, NOW, () => true);
    expect(s.now).toBe("codex");
    expect(s.then).toContain("Waits for Codex till 14:20");
  });

  test("an unknown name is a missing seat; a role alone is a one-off", () => {
    expect(resolveSeat({ preset: "nobody" }, [], entries, null, null, clock, NOW).kind).toBe("missing");
    const one = resolveSeat({ role: "Accessibility tester" }, [], entries, null, { provider: "codex", model: null, effort: null }, clock, NOW);
    expect(one.kind).toBe("one-off");
    expect(one.now).toBe("codex");
  });
});

describe("costSplit", () => {
  test("counts seats per AI they start on, Claude first; the cap counts only with a Claude seat", () => {
    const split = costSplit([{ now: "codex" }, { now: "claude", count: 2 }, { now: "claude" }, { now: null }]);
    expect(split).toEqual([{ provider: "claude", count: 3 }, { provider: "codex", count: 1 }]);
    expect(capCounts(split)).toBe(true);
    expect(capCounts(costSplit([{ now: "codex" }]))).toBe(false);
  });
});

test("the seat window says where a change to the teammate applies", () => {
  expect(seatSheetNote("qa", "global", false)).toBe("Changes @qa on every board it's used on. A seat that can't run falls back by itself.");
  expect(seatSheetNote("qa", "board", false)).toBe("Changes @qa on this board. A seat that can't run falls back by itself.");
  expect(seatSheetNote("qa", "board", true)).toBe("Creates @qa on this board with this AI. A seat that can't run falls back by itself.");
});
