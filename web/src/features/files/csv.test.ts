import { expect, test } from "bun:test";
import { readCsv } from "./csv";

function parse(text: string, tsv = false) {
  const scan = readCsv(text, tsv);
  let step = scan.next();
  while (!step.done) step = scan.next();
  return step.value;
}

test("detect separators outside quotes, preserve quoted text and pad uneven rows", () => {
  const csv = parse('\uFEFF"A,B,C,D";Qty\r\n"red;""blue""\nbox";3;ok\rsolo"');
  expect(csv?.rows).toEqual([["A,B,C,D", "Qty", ""], ['red;"blue"\nbox', "3", "ok"], ['solo"', "", ""]]);
  expect(csv?.numeric).toEqual([false, true, false]);
  expect(parse("a\tb\nc\td\n")?.count).toBe(1);
  expect(parse("a,b,c\td\n", true)?.rows).toEqual([["a,b,c", "d"]]);
  expect(parse("a,b\rc,")?.rows[1]).toEqual(["c", ""]);
});

test("plain text for no separator or unfinished quotes, even after the preview", () => {
  expect(parse("hello\na,b")).toBeNull();
  expect(parse("a,b", true)).toBeNull();
  expect(parse("a,b\n".repeat(205) + '"open')).toBeNull();
});

test("limits keep complete characters and count hidden rows and columns", () => {
  const csv = parse("a,".repeat(119) + "b\n" + "🌷".repeat(1001) + ",x\n" + 'a,"b\nc"\n'.repeat(210));
  expect(csv?.rows).toHaveLength(201);
  expect(csv?.count).toBe(211);
  expect(csv?.columns).toBe(120);
  expect(csv?.rows[1]).toHaveLength(50);
  expect(csv?.rows[1][0]).toBe("🌷".repeat(1000) + "…");
  expect(parse("a,b\n" + "x".repeat(4_999_996))?.count).toBe(1);
  expect(parse("a,b\n" + "x".repeat(4_999_997))?.count).toBeNull();
});
