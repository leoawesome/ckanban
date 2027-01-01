import { expect, test } from "bun:test";
import { roleLook, FIRST_IDEAS, firstJobs, handleOf, ideaBody, MAX_NAME, nameProblem, patLine, roleHello, shortList, startsOn, surpriseLook } from "./joinText";
import { AVATAR_ANIMALS } from "../avatar/avatarLook";

test("a name makes the server's handle", () => {
  expect(handleOf("Mo the Great!")).toBe("mo-the-great");
  expect(handleOf("  ")).toBe("");
  expect(handleOf("x".repeat(40))).toHaveLength(MAX_NAME);
});

test("a name is refused when it is taken, the board's, or another AI's", () => {
  expect(nameProblem("mo", ["mo"])).toBe("There is already a @mo");
  expect(nameProblem("you", [])).toBe("@you is kept for the board");
  expect(nameProblem("claude", [], "codex")).toBe("@claude is kept for Claude");
  expect(nameProblem("codex", [], "codex")).toBeNull();
  expect(nameProblem("mo", ["lily"])).toBeNull();
});

test("the first teammate's jobs are promised on Claude and Codex, never on Gemini or Grok", () => {
  expect([firstJobs("claude"), firstJobs("codex")].map((j) => j.length)).toEqual([3, 3]);
  expect([firstJobs("gemini"), firstJobs("grok"), firstJobs(null)].map((j) => j.length)).toEqual([1, 1, 1]);
});

test("a pat never repeats the line shown, Surprise me never keeps the animal", () => {
  for (const r of [0, 0.3, 0.6, 0.99]) {
    expect(patLine("fox", "That tickles.", () => r)).not.toBe("That tickles.");
    expect(surpriseLook({ animal: "fox", tile: "sand" }, () => r).animal).not.toBe("fox");
  }
  expect(AVATAR_ANIMALS).toContain(surpriseLook({ animal: "fox", tile: "sand" }).animal);
});

test("Good at: the common ones first, those on the team left out, the rest fill up", () => {
  const e = (name: string, have: unknown = null) => ({ name, have });
  expect(shortList([e("reviewer"), e("security"), e("qa"), e("designer", { name: "designer" }), e("engineer"), e("researcher")]).map((x) => x.name)).toEqual(["qa", "researcher", "reviewer", "engineer", "security"]);
});

test("a new teammate runs on another AI than the first one when there is one, and says why", () => {
  const ai = (id: "claude" | "codex" | "grok", ready = true, canRun = ready) => ({ id, ready, canRun });
  expect(startsOn([ai("claude"), ai("codex")], { name: "rusty", ai: "claude" }, "claude")).toEqual({ ai: "codex", why: ", so they can carry on when @rusty rests" });
  // One that can work now goes before one that is resting.
  expect(startsOn([ai("claude"), ai("codex", true, false), ai("grok")], { name: "rusty", ai: "claude" }, "claude").ai).toBe("grok");
  expect(startsOn([ai("claude", false), ai("codex")], { name: "codex", ai: "codex" }, "claude")).toEqual({ ai: "codex", why: ", the only AI signed in here" });
  expect(startsOn([ai("claude"), ai("codex")], null, "claude")).toEqual({ ai: "claude", why: "" });
});

test("the gallery's entries have a hello; an unknown one and someone new too", () => {
  expect(roleHello("qa", "Mo")).toBe("I'm Mo. I click everything twice.");
  expect(roleHello("something-later", "Mo")).toContain("I'm Mo.");
  expect(roleHello(null, "Lily")).toContain("I'm Lily.");
});

test("the first ticket ideas name no AI; only a picked idea has instructions", () => {
  expect(JSON.stringify(FIRST_IDEAS)).not.toMatch(/claude|codex/i);
  expect(ideaBody(FIRST_IDEAS[0].title)).toContain("Do not change, add or delete");
  expect(ideaBody("My own")).toBe("");
});

test("the setup preview follows the first role word", () => {
  expect(roleLook("Developer")).toEqual({ animal: "monkey", tile: "mint" });
  expect(roleLook("Solar Support")).toEqual({ animal: "cockatoo", tile: "violet" });
  expect(roleLook("Devon")).toEqual({ animal: "frog", tile: "navy" });
});

test("joining previews use the server's available faces", () => {
  const faces = { monkey: { animal: "monkey", tile: "black" }, unknown: { animal: "lion", tile: "sky" } } as const;
  expect(roleLook("Developer 2", faces)).toEqual(faces.monkey);
  expect(roleLook("Orchard", faces)).toEqual(faces.unknown);
  expect(roleLook("UIUX Plans and draws screen designs only", faces).animal).toBe("rabbit");
});
