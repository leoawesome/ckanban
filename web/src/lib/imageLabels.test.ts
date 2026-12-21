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
