import { expect, test } from "bun:test";
import * as tags from "./tagText";

const card = (id: string, names: string[], x: object = {}) => ({ id, status: "done", tags: names, ...x });

test("tag counts leave out tasks without a card, as picking the tag does", () => {
  expect(tags.boardTags([card("a", ["post"]), card("b", ["post", "ui"], { tool: true }), card("c", ["ui"], { tool: true, showOnBoard: true })]))
    .toEqual([{ name: "post", count: 1 }, { name: "ui", count: 1 }]);
});

test("the board's tags: the server's counts, with what changed on the loaded cards since", () => {
  const held = [card("a", ["post"]), card("b", ["ui"])];
  const rest = tags.unseenTags([{ name: "post", count: 147 }, { name: "launch", count: 35 }, { name: "ui", count: 1 }], held);
  expect(tags.allTags(rest, held)).toEqual([{ name: "post", count: 147 }, { name: "launch", count: 35 }, { name: "ui", count: 1 }]);
  // A tag added now is there at once, one taken off the last card is gone.
  expect(tags.allTags(rest, [card("a", ["post", "new"]), card("b", [])])).toEqual([{ name: "post", count: 147 }, { name: "launch", count: 35 }, { name: "new", count: 1 }]);
  // An older server sends no list: the loaded cards' tags.
  expect(tags.allTags(tags.unseenTags(undefined, held), held)).toEqual([{ name: "post", count: 1 }, { name: "ui", count: 1 }]);
});

test("a half-typed tag stands for the tags that start with it, a whole one for itself", () => {
  const known = ["post", "poster", "expo", "ui"].map((name) => ({ name, count: 1 }));
  expect(tags.typedTags(["po"], known)).toEqual(["post", "poster"]);
  expect(tags.typedTags(["post"], known)).toEqual(["post"]);
  expect(tags.typedTags(["nope", "u"], known)).toEqual(["nope", "ui"]);
});

test("the tag being typed is the last word of the search", () => {
  for (const [query, tag] of [["#", ""], ["#Po", "po"], ["kitchen #po", "po"], ["#po ", null], ["#po kitchen", null], ["a#b", null], ["", null]] as const) expect(tags.tagAtEnd(query)).toBe(tag);
});
