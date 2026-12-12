// "Ideas I didn't act on" (web/src/features/ideas/ideasText.ts): which are still open, the chip text, run groups.
import { expect, test } from "bun:test";
import { checkAllText, checkMessage, ideaGroups, ideasChipText, openIdeas } from "./ideasText";

const idea = (id: string, at = "a") => ({ id, at, title: `t${id}`, why: "" });

test("answered ideas are no longer open", () => {
  const t = { ideas: [idea("1"), idea("2"), idea("3"), idea("4")], ideaCards: { "2": { state: "dismissed" as const, at: "x" }, "3": { state: "ticket" as const, at: "x", ticketId: "t_9" }, "4": { state: "doing" as const, at: "x" } } };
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

test("check messages ask Claude to judge and do the good ideas here", () => {
  const one = checkMessage([{ title: "Show the reset time", why: "So you know when work picks up." }]);
  expect(one).toBe('Look again at this idea: "Show the reset time" (So you know when work picks up.). Does it make sense? If yes, do it on this ticket now, without asking me again. If not, tell me why in a line or two.');
  expect(checkMessage([{ title: "No why", why: " " }])).toContain('this idea: "No why". Does');
  const all = checkMessage([{ title: "A", why: "a" }, { title: 'Say "hi"', why: "" }, { title: "C", why: "c" }]);
  expect(all).toContain("these 3 ideas:\n1. \"A\" (a)\n2. \"Say 'hi'\"\n3. \"C\" (c)\n");
  expect(all).toContain("Do the ones that do on this ticket right away, without asking me again, and say briefly why you skipped the others.");
  expect(checkAllText(3)).toBe("Check all 3 and do the good ones");
});
