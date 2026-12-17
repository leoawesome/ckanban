import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UsagePanel } from "./UsagePanel";
import type { TicketUsage } from "./usage";

test("Codex only shows a five-hour box and column for a reported limit", () => {
  const show = (fiveHour: number | null) => renderToStaticMarkup(createElement(UsagePanel, {
    ai: "codex", error: null, usage: {
      runs: [{ kind: "work", plans: { codex: { fiveHour, week: 7 } } }],
      plans: { codex: { fiveHour: { total: fiveHour }, week: { total: 7 } } },
    } as unknown as TicketUsage,
  }));
  expect(show(null)).toContain("Codex weekly");
  expect(show(null)).not.toContain("5-hour");
  expect(show(0)).toContain("Codex 5-hour");
  expect(show(3)).toContain(">5-hour</th>");
});
