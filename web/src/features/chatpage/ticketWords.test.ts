import { expect, test } from "bun:test";
import type { PageTicket } from "../../lib/api";
import { askWords, checkWords, countGroups, groupOf, needsText, openWho, rowWho, worksOn } from "./ticketWords";

const t = (state: PageTicket["state"], by: string | null = null) => ({ state, by }) as PageTicket;

test("a stuck ticket needs the user, and a paused or deleted one stands in no group", () => {
  expect(groupOf("stuck")).toBe("needs");
  expect(groupOf("asks")).toBe("needs");
  expect(groupOf("waiting")).toBe(null);
  expect(groupOf("gone")).toBe(null);
});

test("the numbers beside a teammate count only what its chat handed out", () => {
  // One that rests and goes on by itself is neither working nor waiting for the user.
  const rests = { ...t("waiting", "a"), rests: { until: null, auto: true } };
  const followUp = { dueAt: "2099-01-01T09:00:00.000Z" };
  const all = [t("asks", "a"), t("stuck"), t("check", "a"), t("working", "b"), t("done", "a"), t("waiting", "a"), rests, { ...rests, followUp }, { ...t("waiting", "b"), followUp }];
  expect(countGroups(all)).toEqual({ needs: 2, check: 1, working: 1, waiting: 1, snoozed: 0, done: 1 });
  expect(countGroups(all, "a")).toEqual({ needs: 1, check: 1, working: 0, waiting: 0, snoozed: 0, done: 1 });
  expect([needsText(1), needsText(2)]).toEqual(["1 needs you", "2 need you"]);
});

test("the main teammate also counts what needs the user and nobody in the list handed out", () => {
  const all = [t("asks", "a"), t("stuck", "a"), t("asks", "a"), t("asks", "a"), t("asks"), t("asks", "b"), t("stuck", "hidden"), t("working"), t("check"), t("done")];
  const mates = new Set(["a", "b"]);
  expect(countGroups(all, "a", mates)).toEqual({ needs: 6, check: 0, working: 0, waiting: 0, snoozed: 0, done: 0 });
  expect(countGroups(all, "b")).toEqual({ needs: 1, check: 0, working: 0, waiting: 0, snoozed: 0, done: 0 });
});

test("a question counts with the teammate in whose chat it stands, not with the one who handed the ticket out", () => {
  const all = [{ ...t("asks", "a"), asksIn: "b" }, { ...t("asks"), asksIn: "b" }, { ...t("asks", "b"), asksIn: "a" }, t("stuck", "a")];
  expect([countGroups(all, "a", new Set(["a", "b"])).needs, countGroups(all, "b").needs, countGroups(all).needs]).toEqual([2, 2, 4]);
});

test("a teammate works on the tickets at its desk that run now, whoever handed them out and on whatever board", () => {
  const on = (state: PageTicket["state"], who: string | null, more: object = {}) => ({ ...t(state, "a"), who, ...more });
  const mine = [on("working", "b"), on("working", "b", { board: "bakery", by: null })];
  const rests = { until: null, auto: true };
  const all = [...mine, on("working", "a"), on("working", null), on("asks", "b"), on("check", "b"), on("snoozed", "b"), on("done", "b"), on("waiting", "b"), on("waiting", "b", { rests })];
  expect(worksOn(all, "b")).toEqual(mine);
  expect(worksOn(all, "c")).toEqual([]);
});

test("a rest whose time has passed names no time any more", () => {
  const ago = new Date(Date.now() - 60_000).toISOString();
  expect(askWords({ ...t("waiting"), rests: { until: ago, auto: true } })).toBe("Paused at a usage limit, goes on by itself");
  const mine = (until: string | null) => askWords({ ...t("stuck"), ask: null, label: "Limit hit", answer: { ticketId: "x", id: "1", form: null, words: false }, rests: { until, auto: false } });
  expect([mine(ago), mine(null)]).toEqual(["Limit hit, over now", "Limit hit"]);
  expect(askWords({ ...t("waiting"), ask: null })).toBeNull();
});

test("a ticket that waits for a key or a sign-in says so, and any other one without a question keeps its state only", () => {
  const asks = (label: string, ask: string | null = null) => askWords({ ...t("asks"), ask, label, answer: null });
  expect([asks("Add keys"), asks("Connect a service")]).toEqual(["Add keys", "Connect a service"]);
  // Its own words come first; other labels only repeat "Needs you".
  expect([asks("Add keys", "Which shop is it for?"), asks("Needs your answer"), asks("Answer 1 question")]).toEqual(["Which shop is it for?", null, null]);
  // Answered or gone on: the old label says nothing.
  expect(askWords({ ...t("working"), ask: null, label: "Add keys" })).toBeNull();
});

test("a row names its teammate only when it isn't the main one, and a model only when the ticket has its own", () => {
  const on = (model: string | null, modelLabel: string | null, aiName = "Claude") => ({ ai: "claude" as const, aiName, model, modelLabel, effort: "high" });
  const mates = [{ bot: "p", label: "Pip", main: true, runsOn: on("opus", "Opus 5.6") }, { bot: "o", label: "Olive", main: false, runsOn: on(null, null, "Codex") }, { bot: "m", label: "Moss", main: false }];
  const by = (who: string | null, runsOn?: PageTicket["runsOn"]) => ({ ...t("asks"), who, runsOn });
  expect([by("p"), by("o"), by("p", on("sonnet", "Sonnet 5.6")), by("gone"), by(null)].map((x) => rowWho(x, mates))).toEqual([null, "Olive", "Pip on Sonnet 5.6", null, null]);
  expect([by("p"), by("o"), by("p", on("sonnet", "Sonnet 5.6")), by("m"), by("gone"), undefined].map((x) => openWho(x, mates)))
    .toEqual([{ name: "Pip", model: "Opus 5.6" }, { name: "Olive", model: "Codex default" }, { name: "Pip", model: "Sonnet 5.6" }, { name: "Moss", model: null }, null, null]);
});

test("a row leaves out the teammate whose chat it is, and names one who asks without a chat here", () => {
  const mates = [{ bot: "p", label: "Pip", main: true }, { bot: "o", label: "Olive", main: false }];
  expect(rowWho({ ...t("asks"), who: "o" }, mates, "o")).toBeNull();
  expect(rowWho({ ...t("asks"), who: "o" }, mates, "p")).toBe("Olive");
  expect(rowWho({ ...t("asks"), who: "gone", whoName: "Fern" }, mates, "p")).toBe("Fern");
});

test("over an open ticket a teammate's default model isn't named: the ticket's own board can have another", () => {
  const on = { ai: "claude" as const, aiName: "Claude", model: "opus", modelLabel: "Claude Opus 5.6", effort: null };
  const mates = [{ bot: "p", label: "Pip", main: true, runsOn: { ...on, modelDefault: true as const } }];
  const elsewhere = { ...t("asks"), board: "flowers", who: "p" };
  expect(openWho(elsewhere, mates)).toEqual({ name: "Pip", model: "Claude default" });
  expect(openWho({ ...elsewhere, runsOn: { ...on, model: "sonnet", modelLabel: "Claude Sonnet 5.6" } }, mates)).toEqual({ name: "Pip", model: "Sonnet 5.6" });
});

test("a next check is said in the words of the card's badge", () => {
  const now = new Date(2026, 11, 28, 9, 0).getTime(), at = (h: number) => new Date(2026, 11, 28, h, 0).toISOString();
  const says = (hour: number, wait?: object) => checkWords({ dueAt: at(hour), wait } as never, now);
  expect([says(16), says(37), says(8), says(20, { kind: "restart" })]).toEqual(["follows up today 16:00", "follows up tomorrow 13:00", "follows up soon", "waits for the board restart"]);
});
