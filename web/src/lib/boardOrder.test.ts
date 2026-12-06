// Board order (web/src/lib/boardOrder.ts): main boards first, then Less used, each group in the server's order;
// only main boards get the 1…9 keys.
import { expect, test } from "bun:test";
import { digitBoards, orderBoards } from "./boardOrder";

const b = (slug: string, lessUsed?: boolean) => ({ slug, lessUsed });

test("Less used boards go last and keep their order; boards without the field are main boards", () => {
  const order = orderBoards([b("a"), b("hyrox", true), b("c", false), b("bookshelf", true), b("e")]).map((x) => x.slug);
  expect(order).toEqual(["a", "c", "e", "hyrox", "bookshelf"]);
});

test("1…9 reach main boards only, at most nine", () => {
  expect(digitBoards([b("a"), b("low", true), b("c")]).map((x) => x.slug)).toEqual(["a", "c"]);
  const many = Array.from({ length: 12 }, (_, i) => b(`m${i}`));
  expect(digitBoards(many)).toHaveLength(9);
});
