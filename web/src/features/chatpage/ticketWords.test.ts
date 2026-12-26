import { expect, test } from "bun:test";
import type { PageTicket } from "../../lib/api";
import { countGroups, groupOf, needsText, openWho, rowWho } from "./ticketWords";

const t = (state: PageTicket["state"], by: string | null = null) => ({ state, by }) as PageTicket;

test("a stuck ticket needs the user, and a paused or deleted one stands in no group", () => {
  expect(groupOf("stuck")).toBe("needs");
  expect(groupOf("asks")).toBe("needs");
  expect(groupOf("waiting")).toBe(null);
  expect(groupOf("gone")).toBe(null);
});

test("the numbers beside a teammate count only what its chat handed out", () => {
  const all = [t("asks", "a"), t("stuck"), t("check", "a"), t("working", "b"), t("done", "a"), t("waiting", "a")];
  expect(countGroups(all)).toEqual({ needs: 2, check: 1, working: 1, done: 1 });
  expect(countGroups(all, "a")).toEqual({ needs: 1, check: 1, working: 0, done: 1 });
  expect([needsText(1), needsText(2)]).toEqual(["1 needs you", "2 need you"]);
});

test("a row names its teammate only when it isn't the main one, and a model only when the ticket has its own", () => {
  const on = (model: string | null, modelLabel: string | null, aiName = "Claude") => ({ ai: "claude" as const, aiName, model, modelLabel, effort: "high" });
  const mates = [{ bot: "p", label: "Pip", main: true, runsOn: on("opus", "Opus 5.6") }, { bot: "o", label: "Olive", main: false, runsOn: on(null, null, "Codex") }, { bot: "m", label: "Moss", main: false }];
  const by = (who: string | null, runsOn?: PageTicket["runsOn"]) => ({ ...t("asks"), who, runsOn });
  expect([by("p"), by("o"), by("p", on("sonnet", "Sonnet 5.6")), by("gone"), by(null)].map((x) => rowWho(x, mates))).toEqual([null, "Olive", "Pip on Sonnet 5.6", null, null]);
  expect([by("p"), by("o"), by("p", on("sonnet", "Sonnet 5.6")), by("m"), by("gone"), undefined].map((x) => openWho(x, mates)))
    .toEqual([{ name: "Pip", model: "Opus 5.6" }, { name: "Olive", model: "Codex default" }, { name: "Pip", model: "Sonnet 5.6" }, { name: "Moss", model: null }, null, null]);
});
