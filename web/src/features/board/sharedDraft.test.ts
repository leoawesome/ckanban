import { afterAll, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { boxAt, editBox, moveBox, placeShare, sharedLabel, writeBox } from "./sharedDraft";
import { save, prune, MAX_AGE } from "../../lib/drafts";

GlobalRegistrator.register();
afterAll(() => GlobalRegistrator.unregister());
beforeEach(() => localStorage.clear());

const a = "ckanban.draft.shop.chatpage-a", b = "ckanban.draft.shop.chatpage-b";
const share = { title: "", text: "Check\u200b this", url: "https://example.org", pictures: [], left: [] };
const quote = "Shared from another app:\n> https://example.org\n> \n> Check this\n\n";
for (const edited of [false, true]) test(edited ? "changed older words stay" : "earlier words stay and later words move", () => {
  writeBox(a, { v: "Earlier" });
  writeBox(b, { v: "Other words" });
  placeShare(a, "one", share);
  expect(boxAt(a).v).toBe("Earlier\n\n" + quote);
  const box = boxAt(a);
  const changed = edited ? editBox(box, box.v.replace("Earlier", "Changed")) : box;
  writeBox(a, editBox(changed, changed.v + "Later"));
  moveBox(a, b);
  expect(boxAt(a).v).toBe(edited ? "Changed" : "Earlier");
  expect(boxAt(a).marks?.length ?? 0).toBe(0);
  expect(boxAt(b).v).toBe("Other words\n\n" + quote + "Later");
  expect(sharedLabel(boxAt(b).marks![0])).toBe("https://example.org");
});

test("two shares have separate boundaries and replaying either doesn't duplicate it", () => {
  placeShare(a, "one", share);
  placeShare(a, "two", { ...share, text: "Another", url: "" });
  placeShare(a, "one", share);
  moveBox(a, b);
  expect(boxAt(a).v).toBe(quote);
  expect(boxAt(b).v).toBe("Shared from another app:\n> Another\n\n");
  expect(editBox(boxAt(b), "").marks).toEqual([]);
});

test("an interrupted upload outlives draft pruning. Removing the last attachment clears Not sent", () => {
  const pictures = [new File(["pdf"], "Menu.pdf"), new File(["text"], "Info.txt")];
  placeShare(a, "one", { ...share, text: "", url: "", pictures });
  prune(localStorage, Date.now() + MAX_AGE + 1);
  const box = boxAt(a);
  expect(sharedLabel(box.marks![0])).toBe("Menu.pdf, Info.txt");
  const smaller = editBox(box, box.marks![0].parts[1].token);
  expect(sharedLabel(smaller.marks![0])).toBe("Info.txt");
  expect(editBox(smaller, "my words").marks).toEqual([]);
});

for (const closed of [false, true]) test("older upload cleanup stays behind, closed = " + closed, () => {
  const token = "![uploading image 3…]()";
  writeBox(a, { v: "For A only\n" + token });
  placeShare(a, "one", share);
  const box = boxAt(a);
  const v = box.v.replace(token, "");
  if (closed) save(localStorage, a, v);
  else writeBox(a, editBox(box, v));
  moveBox(a, b);
  expect(boxAt(a).v).toContain("For A only");
  expect(boxAt(b).v).toBe(quote);
});

test("a crossing edit moves both shares, a second Change leaves no empty mark", () => {
  writeBox(a, { v: "Earlier" });
  writeBox(b, { v: "Target" });
  placeShare(a, "one", share);
  placeShare(a, "two", { ...share, text: "Second" });
  const box = boxAt(a);
  writeBox(a, editBox(box, box.v.replace("Check this\n\n\n\nShared from another app:\n> https", "Merged Shared from another app:\n> http")));
  moveBox(a, b);
  expect(boxAt(a).v).toBe("");
  moveBox(b, "third");
  expect(boxAt(b).marks?.map(m => m.id)).toEqual(["one"]);
  expect(boxAt(b).v).toContain("Merged");
  expect(boxAt("third").marks?.map(m => m.id)).toEqual(["two"]);
  expect(boxAt("third").v).toStartWith("Shared from another app:");
});
