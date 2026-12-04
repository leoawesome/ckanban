import { expect, test } from "bun:test";
import { ANIMALS } from "./animals";
import { BUILTIN_TEAMMATES, editorPeople, lookLine, pickAnimal, sameLook } from "./avatarEditorText";
import { AVATAR_ANIMALS, CLAUDE_LOOK, TEAMMATE_LOOKS } from "./avatarLook";

test("the list: Claude, You, then the teammates, each once", () => {
  const built = editorPeople("Max", null);
  expect(built.slice(0, 2)).toEqual([{ who: "claude", label: "Max" }, { who: "you", label: "You" }]);
  expect(built.slice(2).map((p) => p.who)).toEqual(BUILTIN_TEAMMATES.map((b) => b.who));
  // The board's own list (built-ins and the user's), plus anyone else passed in, without repeats.
  const board = editorPeople("Claude", [{ name: "reviewer", role: "Code reviewer" }, { name: "my-helper", role: "" }], [{ who: "reviewer", label: "x" }, { who: "extra", label: "Extra" }, { who: "claude", label: "Claude" }]);
  expect(board.map((p) => `${p.who}:${p.label}`)).toEqual(["claude:Claude", "you:You", "reviewer:Code reviewer", "my-helper:my-helper", "extra:Extra"]);
});

test("every built-in in the list has its own look", () => {
  for (const b of BUILTIN_TEAMMATES) expect(TEAMMATE_LOOKS[b.who]).toBeTruthy();
});

test("the look in words", () => {
  expect(lookLine(CLAUDE_LOOK)).toBe("Fox · Cream");
  expect(lookLine({ animal: "panda", tile: "forest" })).toBe("Panda · Forest");
});

test("picking an animal also picks its own tile", () => {
  for (const a of AVATAR_ANIMALS) expect(pickAnimal(a)).toEqual({ animal: a, tile: ANIMALS[a].tile });
  expect(pickAnimal("owl")).toEqual({ animal: "owl", tile: "violet" });
  expect(sameLook(pickAnimal("fox"), CLAUDE_LOOK)).toBe(true);
  expect(sameLook({ animal: "fox", tile: "sky" }, CLAUDE_LOOK)).toBe(false);
});
