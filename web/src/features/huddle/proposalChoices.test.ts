import { expect, test } from "bun:test";
import type { RunsOnAi } from "../team/runsOn";
import { effortLevels, hostIndex, matches, seatRules } from "./proposalChoices";

test("search includes roles and handles, excludes seated people and limits results", () => {
  const team = [{ name: "qa", label: "Phone tester" }, { name: "qa-lead", does: "Tests on phones" }];
  expect(matches(team, new Set(["qa"]), " PHONE ", 10)).toEqual([team[1]]);
  expect(matches(team, new Set(), "@qa", 1)).toEqual([team[0]]);
  expect(matches(team, new Set(), "absent", 10)).toEqual([]);
});

test("effort respects the chosen model, including a fixed model", () => {
  const gallery = { ais: [{ id: "codex", efforts: ["high"], models: [
    { id: "first", default: true, defaultEffort: "low", efforts: ["low", "medium"] },
    { id: "fixed", efforts: [] },
  ] }] } as unknown as { ais: RunsOnAi[] };
  const runs = { provider: "codex", model: null, effort: null } as const;
  expect(effortLevels(gallery, runs)).toMatchObject({ saved: "low", levels: ["low", "medium"] });
  expect(effortLevels(gallery, { ...runs, effort: "medium" }).saved).toBe("medium");
  expect(effortLevels(gallery, { ...runs, model: "fixed" }).levels).toEqual([]);
});

test("a row without a model uses the board model and effort, and retired models use the AI default", () => {
  const settings = { board: { codexModel: "other", codexEffort: "high" }, ais: [
    { id: "codex", models: [{ id: "first", default: true, efforts: ["medium"] }, { id: "other", efforts: ["low", "high"] }] },
  ] as unknown as RunsOnAi[] };
  const runs = { provider: "codex", model: null, effort: null } as const;
  expect(effortLevels(settings, runs)).toMatchObject({ saved: "high", levels: ["low", "high"] });
  expect(effortLevels(settings, { ...runs, model: "retired" }).levels).toEqual(["medium"]);
});

test("explicit host and lead monitor unless overridden, inherited leads keep their mode", () => {
  const preset = { mode: "tagged", lead: true } as const;
  for (const mode of [undefined, "tagged", "monitor"] as const) {
    expect(seatRules({ host: true, mode }, preset).mode).toBe(mode ?? "monitor");
    expect(seatRules({ lead: true, mode }, preset).mode).toBe(mode ?? "monitor");
    expect(seatRules({ mode }, preset).mode).toBe(mode ?? "tagged");
  }
});

test("only untouched squads fall back to the first lead", () => {
  const rows = [{ lead: false }, { lead: true }, { lead: true }];
  expect(hostIndex(rows, true)).toBe(1);
  expect(hostIndex(rows, false)).toBe(-1);
  expect(hostIndex(rows, true, true)).toBe(-1);
  expect(hostIndex([...rows, { host: true }], true)).toBe(3);
});
