import { expect, test } from "bun:test";
import { toastOrder } from "./toastOrder";

const a = { id: 1, ms: 8000, tone: "ok", action: { label: "Undo" } };
const b = { ...a, id: 6, tone: "info" };
const others = [{ ...a, id: 2, ms: 0 }, { ...a, id: 3, tone: "error" },
  { ...a, id: 4, action: { label: "Open" } }, { ...a, id: 5, action: undefined }];
const list = [a, ...others, b];
test("only timed non-error Undos fold, newest first, other messages stay in order", () => {
  expect(toastOrder(list, true)).toEqual({ undos: [b, a], others, newest: 6 });
  expect(toastOrder([...list, { ...b, id: 7, leaving: true }], true).newest).toBe(6);
  expect(toastOrder([...list, { ...a, id: 8, tone: "error" }], true).newest).toBe(8);
});
test("desktop order stays chronological", () => {
  expect(toastOrder(list, false)).toEqual({ undos: [], others: list, newest: 6 });
});
