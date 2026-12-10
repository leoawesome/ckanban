// "Ideas I didn't act on" (web/src/features/ideas/ideasText.ts): which are still open, the chip text, run groups.
import { expect, test } from "bun:test";
import { ideaGroups, ideasChipText, openIdeas } from "./ideasText";

const idea = (id: string, at = "a") => ({ id, at, title: `t${id}`, why: "" });

test("answered ideas are no longer open", () => {
  const t = { ideas: [idea("1"), idea("2"), idea("3")], ideaCards: { "2": { state: "dismissed" as const, at: "x" }, "3": { state: "ticket" as const, at: "x", ticketId: "t_9" } } };
  expect(openIdeas(t).map((i) => i.id)).toEqual(["1"]);
  expect(openIdeas({})).toEqual([]);
});

test("the chip counts ideas", () => {
  expect(ideasChipText(1)).toBe("1 idea");
  expect(ideasChipText(4)).toBe("4 ideas");
});

test("ideas group by the run that left them", () => {
  const g = ideaGroups([idea("1", "a"), idea("2", "a"), idea("3", "b")]);
  expect(g.map((x) => [x.at, x.ideas.length])).toEqual([["a", 2], ["b", 1]]);
});
