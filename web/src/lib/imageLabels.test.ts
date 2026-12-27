import { expect, test } from "bun:test";
import { editNote, imageIndex, imageNote, markdownOf } from "./imageLabels";

const first = { at: 0, label: "[Image 1]", token: "one" };
const second = { at: 10, label: "[Image 2]", token: "two" };
const note = { text: first.label + "\n" + second.label, photos: [first, second] };

test("deleting either line keeps the other photo even when their labels share a prefix", () => {
  expect(editNote(note, second.label).photos).toEqual([{ ...second, at: 0 }]);
  expect(editNote(note, first.label).photos).toEqual([first]);
});

test("backspace removes the whole label and preserves surrounding text", () => {
  const next = editNote(note, "[Image 1\n[Image 2]");
  expect(next.text).toBe("\n[Image 2]");
  expect(next.photos).toEqual([{ ...second, at: 1 }]);
});

test("an identical typed label does not duplicate the upload", () => {
  const next = editNote(note, note.text + first.label);
  expect(next.photos).toEqual(note.photos);
});

test("restored images and new uploads share numbering and keep their original links", () => {
  const link = "![screen](/api/attachments/" + "a".repeat(32) + ".png)";
  const raw = "Before\n" + link + "\n![uploading image 7…]()\nAfter";
  const draft = imageNote(raw);
  expect(draft.text).toBe("Before\n[Image 1]\n[Image 2]\nAfter");
  expect(markdownOf(editNote(draft, "Hi " + draft.text))).toBe("Hi " + raw);
  expect(markdownOf(editNote(draft, draft.text.replace("[Image 2]\n", "")))).toBe("Before\n" + link + "\nAfter");
  expect(imageIndex(draft, draft.text.indexOf("After"), true)).toBe(raw.indexOf("After"));
  expect(imageIndex(draft, raw.indexOf("After"), false)).toBe(draft.text.indexOf("After"));
  expect(imageIndex(draft, 10, true)).toBe(7 + link.length);
  expect(imageIndex(draft, 10, true, true)).toBe(7);
});

const pdf = (n: number) => `/api/attachments/${String(n).repeat(32)}.pdf`;
const cake = (n: number) => `[cake-prices.pdf](${pdf(n)})`;
/** Types `text` over the box of `raw`: the Markdown that is kept. */
const typed = (raw: string, change: (shown: string) => string) => markdownOf(editNote(imageNote(raw), change(imageNote(raw).text)));

test("a file shows its name, never its address, also while it uploads and beside a photo", () => {
  const raw = `Prices:\n${cake(1)}\n[Uploading menu.docx…](#upload-3)\n![image](/api/attachments/${"a".repeat(32)}.png)\nThanks`;
  const note = imageNote(raw);
  expect(note.text).toBe("Prices:\n[cake-prices.pdf]\n[Uploading menu.docx…]\n[Image 1]\nThanks");
  expect(markdownOf(note)).toBe(raw);
  expect(typed(raw, (t) => `Hi ${t}!`)).toBe(`Hi ${raw}!`);
});

test("two files with one name are told apart, and deleting one keeps the other", () => {
  const raw = `${cake(1)}\n${cake(2)}\n[Uploading cake-prices.pdf…](#upload-3)`;
  expect(imageNote(raw).text).toBe("[cake-prices.pdf]\n[cake-prices.pdf 2]\n[Uploading cake-prices.pdf 3…]");
  const two = `${cake(1)}\n${cake(2)}`;
  expect(typed(two, (t) => t.replace("[cake-prices.pdf]\n", ""))).toBe(cake(2));
  expect(typed(two, (t) => t.replace("\n[cake-prices.pdf 2]", ""))).toBe(cake(1));
});

test("no two labels are the same, also when a file is named like another label", () => {
  const raw = `[Image 1](${pdf(1)})\n![image](/api/attachments/${"a".repeat(32)}.png)\n[a 2](${pdf(2)})\n[a](${pdf(3)})\n[a](${pdf(4)})`;
  const labels = imageNote(raw).photos.map((p) => p.label);
  expect(new Set(labels).size).toBe(labels.length);
  expect(labels[1]).toBe("[Image 1]");
  expect(markdownOf(imageNote(raw))).toBe(raw);
});

test("backspace right after a file takes the whole label, and a bracket typed before it stays the user's", () => {
  expect(typed(`Hi\n${cake(1)}`, (t) => t.slice(0, -1))).toBe("Hi\n");
  const raw = `[see ${cake(1)}`;
  expect(imageNote(raw).text).toBe("[see [cake-prices.pdf]");
});

test("the caret after a file's label maps onto the text and back", () => {
  const raw = `${cake(1)}\nHi`;
  const note = imageNote(raw);
  const at = "[cake-prices.pdf]".length;
  expect(imageIndex(note, at, true)).toBe(cake(1).length);
  expect(imageIndex(note, cake(1).length, false)).toBe(at);
});

test("a label this box dropped stands for its photo again only when one change puts all of it back", () => {
  const words = { text: "Hi ", photos: [] };
  const dropped = [{ ...first, before: { text: "[Image 1]", photos: [first] } }];
  const put = (before: string, after: string, at = after.length) =>
    editNote({ ...words, text: before }, after, { dropped, from: at, to: at }).photos;
  expect(put("Hi ", "Hi [Image 1]")).toEqual([expect.objectContaining({ at: 3, token: "one" })]);
  expect(put("Hi [Image 1", "Hi [Image 1]")).toEqual([]);
  expect(put("[Image 1", "[Image 1]")).toEqual([]);
  expect(put("Hi ", "Hi [Image 2]")).toEqual([]);
  expect(editNote(words, "Hi [Image 1]").photos).toEqual([]);
});
