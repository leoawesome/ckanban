import { expect, test } from "bun:test";
import { editNote } from "./useTicketNote";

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
