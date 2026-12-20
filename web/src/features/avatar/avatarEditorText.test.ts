import { expect, test } from "bun:test";
import { ANIMALS } from "./animals";
import { BUILTIN_TEAMMATES, editorPeople, lookLine, pickAnimal, sameLook } from "./avatarEditorText";
import { AVATAR_ANIMALS, TEAMMATE_LOOKS } from "./avatarLook";

const FOX = { animal: "fox", tile: "cream" } as const;
test("only the human and teammates appear once", () => {
  expect(editorPeople(null)).toEqual([{ who: "you", label: "You" }]);
  // The board's own list (built-ins and the user's), plus anyone else passed in, without repeats.
  const board = editorPeople([{ name: "reviewer", role: "Code reviewer" }, { name: "my-helper", role: "" }], [{ who: "reviewer", label: "x" }, { who: "extra", label: "Extra" }, { who: "claude", label: "Claude" }]);
  expect(board.map((p) => `${p.who}:${p.label}`)).toEqual(["you:You", "reviewer:Code reviewer", "my-helper:my-helper", "extra:Extra"]);
});

test("every built-in in the list has its own look", () => {
  for (const b of BUILTIN_TEAMMATES) expect(TEAMMATE_LOOKS[b.who]).toBeTruthy();
});

test("the look in words", () => {
  expect(lookLine(FOX)).toBe("Fox · Cream");
  expect(lookLine({ animal: "panda", tile: "forest" })).toBe("Panda · Forest");
});

test("picking an animal also picks its own tile", () => {
  for (const a of AVATAR_ANIMALS) expect(pickAnimal(a)).toEqual({ animal: a, tile: ANIMALS[a].tile });
  expect(pickAnimal("owl")).toEqual({ animal: "owl", tile: "violet" });
  expect(sameLook(pickAnimal("fox"), FOX)).toBe(true);
  expect(sameLook({ animal: "fox", tile: "sky" }, FOX)).toBe(false);
});
