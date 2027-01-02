import { describe, expect, test } from "bun:test";
import { fromHit, queryWords, wordHits } from "./chatHits";

describe("chat search highlight", () => {
  test("query words: lower case, no repeats, quotes trimmed", () => {
    expect(queryWords("  SQLite index sqlite \"quoted\" ")).toEqual(["sqlite", "index", "quoted"]);
  });

  test("marks words where a word starts, any case", () => {
    const text = "An SQLite Index, reindex";
    const at = wordHits(text, "index");
    expect(at).toEqual([10, 11, 12, 13, 14]);
    expect(wordHits("PR#12 here", "#12")).toEqual([2, 3, 4]);
    expect(wordHits("nothing", "")).toEqual([]);
  });
});

test("phone excerpts start near the complete match", () => {
  expect(fromHit("It takes time to learn how other bakeries do it.", "bakeries do it")).toBe("…how other bakeries do it.");
});
