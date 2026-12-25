import { beforeEach, expect, mock, test } from "bun:test";

const shown: { text: string; opts: { action: { label: string; run: () => void }; ms?: number } }[] = [];
const real = await import("../../components/toast");
mock.module("../../components/toast", () => ({ ...real, toast: (text: string, opts: any) => { shown.push({ text, opts }); return shown.length; } }));
const { offerDiscarded } = await import("./discardUndo");

/** The message box that shows now: which ticket's, and what is in it. */
let box: { key: string; text: string; put: (t: string) => void } | null;
let saved: Map<string, string>;
let store: any;
beforeEach(() => {
  shown.length = 0;
  saved = new Map();
  store = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v), removeItem: (k: string) => saved.delete(k) };
  box = { key: "a", text: "", put: (t) => { box!.text = t; } };
});
const offer = () => offerDiscarded({ id: "m1", key: "a", text: "Order the bags" }, () => box, store);
const undo = () => shown.at(-1)!.opts.action.run();

test("Discard says so, puts nothing back by itself, and Undo puts the words in the empty box", () => {
  offer();
  expect(shown.map((s) => [s.text, s.opts.action.label])).toEqual([["Message discarded", "Undo"]]);
  expect(box!.text).toBe("");
  undo();
  expect(box!.text).toBe("Order the bags");
  expect(shown).toHaveLength(1);
});

test("with something typed in the box, Undo says so, keeps what is there and stays", () => {
  offer();
  box!.text = "Something else";
  undo();
  expect(box!.text).toBe("Something else");
  expect(shown.at(-1)!.text).toBe("Empty your message box first, then press Undo");
  expect(shown.at(-1)!.opts.ms).toBe(0);
  box!.text = "  ";
  undo();
  expect(box!.text).toBe("Order the bags");
});

test("another ticket is open, or none: the words wait in their own ticket's box, never in the open one", () => {
  for (const other of [{ key: "b", text: "", put: () => { throw new Error("wrong ticket"); } }, null]) {
    saved.clear();
    box = other;
    offer();
    undo();
    expect(JSON.parse(saved.get("a")!).v).toEqual({ typed: "Order the bags", noRestart: true });
    expect(shown.at(-1)!.text).toBe("The message is back in its ticket's message box");
  }
  // Words waiting there already stay.
  saved.set("a", JSON.stringify({ v: { typed: "Older words" }, at: Date.now() }));
  offer();
  undo();
  expect(JSON.parse(saved.get("a")!).v).toEqual({ typed: "Older words" });
  expect(shown.at(-1)!.text).toContain("Empty your message box");
});
