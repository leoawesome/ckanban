import { expect, test } from "bun:test";
import type { PageTicket } from "../../lib/api";
import { countGroups, groupOf, needsText } from "./ticketWords";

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
