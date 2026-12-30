import { expect, test } from "bun:test";
import type { VisitedPage } from "../../lib/api";
import { byDay, enterPick, isAddress, marked, searchUrl } from "./addressWords";

const page = (p: Partial<VisitedPage>): VisitedPage => ({ browser: "shop", browserName: "Shop", url: "https://app-ads.example.com/", title: "Example Ads", at: 0, own: false, site: true, ...p });

test("an address is told from words", () => {
  for (const t of ["example.com", " example.com/a b".trim().split(" ")[0], "https://x.example/a?b", "localhost", "localhost:5173/cart", "127.0.0.1:80", "mac:3000", "bücher.example", "file:///etc", "[::1]:80", "a.example?q=1"]) expect([t, isAddress(t)]).toEqual([t, true]);
  for (const t of ["ads", "cake shop", "what is 1.5", "1.5", "bread.", "how: to", "example.com is down", ""]) expect([t, isAddress(t)]).toEqual([t, false]);
  expect(searchUrl(" cakes & tea ")).toBe("https://www.google.com/search?q=cakes%20%26%20tea");
});

test("Enter opens a page only when the words name its site", () => {
  expect(enterPick("ads", [page({})])).toBe(0);
  expect(enterPick("ads", [page({ site: false }), page({})])).toBe(-1);
  expect(enterPick("app-ads.example.com", [page({})])).toBe(-1);
  expect(enterPick("ads", [])).toBe(-1);
});

test("the words are marked where they begin a word, else anywhere", () => {
  const hits = (t: string, q: string) => marked(t, q).map((x) => (x.hit ? `[${x.text}]` : x.text)).join("");
  expect(hits("app-ads.example.com/threads", "ads")).toBe("app-[ads].example.com/threads");
  expect(hits("Threads", "hre")).toBe("T[hre]ads");
  expect(hits("Cakes (new)", "new) cak")).toBe("[Cak]es ([new)]");
  expect(hits("Cakes", " ")).toBe("Cakes");
});

test("the last pages stand under their day, Chrome's sites apart", () => {
  const now = new Date(2026, 5, 10, 9), at = (d: number, h: number) => new Date(2026, 5, d, h).getTime();
  const own = (n: number) => page({ own: true, at: n });
  expect(byDay([own(at(10, 0)), own(at(9, 23)), own(at(9, 1)), page({ at: at(10, 8) })], now).map((x) => [x.day, x.pages.length])).toEqual([["Today", 1], ["Yesterday", 2], ["Sites in your browsers", 1]]);
});

test("with a browser picked, Enter opens only a page of that one", () => {
  const mine = page({ browser: "mine" });
  expect(enterPick("ads", [page({}), mine], "mine")).toBe(1);
  expect(enterPick("ads", [page({}), page({ browser: "mine", site: false })], "mine")).toBe(-1);
  expect(enterPick("ads", [page({})], "mine")).toBe(-1);
});
