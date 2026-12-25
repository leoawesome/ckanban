import { expect, test } from "bun:test";
import type { FeatureTicket } from "../family/family";
import { featureChoices } from "./featureChoices";

const ticket = (id: string, title: string, over: Partial<FeatureTicket> = {}) => ({ id, title, status: "running", createdAt: "2026-12-01T00:00:00.000Z", main: true, ...over }) as FeatureTicket;
const labels = (...args: Parameters<typeof featureChoices>) => featureChoices(...args).map((o) => o.label);
const shop = ticket("t_shop", "Shop");

test("a saved feature the page didn't load is named, and only one without a title is gone", () => {
  expect(labels([shop], "t_old", "schedule", { id: "t_old", title: "Winter sale" })).toEqual(["Put each run in: Shop", "Put each run in: Winter sale"]);
  expect(labels([], "t_old", "automation", { id: "t_old", title: "Winter sale" })).toEqual(["Put each new ticket in: Winter sale"]);
  expect(labels([], "t_old", "schedule", { id: "t_old", title: null })).toEqual(["Put each run in: a ticket that no longer exists"]);
});

test("the saved feature stays in the list after another pick, once", () => {
  const saved = { id: "t_old", title: "Winter sale" };
  expect(featureChoices([shop], "t_shop", "schedule", saved).map((o) => o.value)).toEqual(["t_shop", "t_old"]);
  expect(featureChoices([shop], "", "schedule", saved).map((o) => o.value)).toEqual(["t_shop", "t_old"]);
  expect(featureChoices([shop], "", "schedule", { id: "t_shop", title: "Shop" }).map((o) => o.value)).toEqual(["t_shop"]);
  expect(featureChoices([shop], "", "schedule", { id: "", title: null }).map((o) => o.value)).toEqual(["t_shop"]);
});

test("what the page holds goes before the saved title", () => {
  const saved = { id: "t_old", title: "Old name" };
  expect(labels([ticket("t_old", "New name", { status: "done" })], "t_old", "schedule", saved)).toEqual(["Put each run in: New name (done: runs move it back to Review)"]);
  expect(labels([ticket("t_old", "A task", { main: false })], "t_old", "schedule", saved)).toEqual(["Put each run in: A task (can't take tasks now)"]);
});

test("a new pick that left the page stays picked, and isn't called gone", () => {
  expect(labels([], "t_shop", "schedule", { id: "t_old", title: "Winter sale" })).toEqual(["Put each run in: Winter sale", "Put each run in: a feature not in this list now"]);
});
