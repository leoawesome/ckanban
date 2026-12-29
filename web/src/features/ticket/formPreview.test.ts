// A mockup previewed from a questions form (web/src/features/ticket/formPreview.ts): Back returns to the chat, the
// preview flips through that question's mockups, and "Use this design" picks into the form's saved progress.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { formKey, loadSaved, save, type Store } from "../../lib/drafts";
import { layersOf, openBackEntry, resetBackEntries } from "../../app/backEntry";
import { closeOutput, flipTo, isPicked, loadProgress, openOutput, markAnswer, photosAnswer, pickAnswer, pickFromPreview, previewOptions, typeAnswer, wordsOn, type FormPreview } from "./formPreview";
import { type Answer, answerText, type Progress } from "./questionForms";

function memStore(): Store & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v); },
    removeItem: (k) => { data.delete(k); },
    key: (i) => [...data.keys()][i] ?? null,
    get length() { return data.size; },
  };
}

const questions: FormPreview["questions"] = [
  { question: "Which landing page?", options: [
    { label: "a: warm", mockup: "a.html" }, { label: "b: grid" }, { label: "c: dark", mockup: "c.html" }, { label: "d: plain", mockup: "d.html" },
  ] },
  { question: "Which extras?", multiSelect: true, options: [{ label: "FAQ", mockup: "faq.html" }, { label: "Prices", mockup: "prices.html" }] },
];
const key = formKey("b", "t1", "u1");
const from = (step: number): FormPreview => ({ key, questions, step });

test("flip: only that question's options with a mockup, wrapping both ways", () => {
  const list = previewOptions(from(0));
  expect(list.map((o) => o.file)).toEqual(["mockups/a.html", "mockups/c.html", "mockups/d.html"]); // b has none: skipped
  expect(flipTo(list, "mockups/a.html", 1)).toBe("mockups/c.html");
  expect(flipTo(list, "mockups/d.html", 1)).toBe("mockups/a.html");
  expect(flipTo(list, "mockups/a.html", -1)).toBe("mockups/d.html");
  expect(flipTo(list, "mockups/x.html", 1)).toBe("mockups/x.html");
  // A mockup missing from the outputs folder is skipped too.
  expect(previewOptions(from(0), new Set(["mockups/a.html", "mockups/d.html"])).map((o) => o.label)).toEqual(["a: warm", "d: plain"]);
  expect(previewOptions(from(1)).map((o) => o.label)).toEqual(["FAQ", "Prices"]);
});

test("flip: a mockup saved at the outputs root is used where it is", () => {
  expect(previewOptions(from(0), new Set(["a.html", "mockups/c.html"])).map((o) => o.file)).toEqual(["a.html", "mockups/c.html"]);
});

test("Use this design: picks the option in the form's saved progress, on that question", () => {
  const store = memStore();
  // A new form starts on its first option; the user had typed a note and moved to question 2.
  save(store, key, { ...loadProgress(store, from(0)), step: 1, note: "hi" } satisfies Progress);
  expect(isPicked(store, from(0), "a: warm")).toBe(true);
  expect(isPicked(store, from(0), "c: dark")).toBe(false);
  pickFromPreview(store, from(0), "c: dark");
  const p = loadSaved<Progress>(store, key)!;
  expect(p.answers[0].picked).toEqual(["c: dark"]);
  expect(p.step).toBe(0); // the chat shows the question the preview was for
  expect(p.note).toBe("hi"); // nothing else lost
  expect(isPicked(store, from(0), "c: dark")).toBe(true);
});

test("Use this design: one-answer questions keep typed text, a second pick takes it off; many-answer questions toggle", () => {
  const store = memStore();
  const start = loadProgress(store, from(0));
  save(store, key, { ...start, answers: [{ picked: [], otherOn: true, other: "my own" }, start.answers[1]] });
  pickFromPreview(store, from(0), "d: plain");
  expect(loadSaved<Progress>(store, key)!.answers[0]).toEqual({ picked: ["d: plain"], otherOn: true, other: "my own", tapped: true });
  pickFromPreview(store, from(0), "d: plain");
  expect(loadSaved<Progress>(store, key)!.answers[0]).toEqual({ picked: [], otherOn: true, other: "my own" });

  pickFromPreview(store, from(1), "Prices");
  pickFromPreview(store, from(1), "FAQ");
  expect(loadSaved<Progress>(store, key)!.answers[1].picked).toEqual(["Prices", "FAQ"]);
  pickFromPreview(store, from(1), "Prices");
  expect(loadSaved<Progress>(store, key)!.answers[1].picked).toEqual(["FAQ"]);
});

test("Use this design: picking the option the form started with is remembered as his own pick", () => {
  const store = memStore();
  pickFromPreview(store, from(0), "a: warm"); // already the starting pick
  const a = loadProgress(store, from(0)).answers[0];
  expect(a.tapped).toBe(true);
  expect(typeAnswer(a, "but bigger").picked).toEqual(["a: warm"]);
});

const words = (picked: string[], other = "my own"): Answer => ({ picked, otherOn: !!other, other });

test("pick-one: a tapped option stays when he types, one filled in beforehand gives way", () => {
  const filled = words(["A"], "");
  expect(typeAnswer(filled, "mine")).toEqual({ picked: [], otherOn: true, other: "mine" });
  const tapped = pickAnswer(filled, "A");
  expect(typeAnswer(tapped, "mine")).toMatchObject({ picked: ["A"], otherOn: true, other: "mine" });
  // Taking the words out again leaves the pick, as before.
  expect(typeAnswer(typeAnswer(tapped, "mine"), "")).toMatchObject({ picked: ["A"], otherOn: false, other: "" });
  expect(typeAnswer(filled, "  ").picked).toEqual(["A"]);
});

test("pick-one with words there: a tap keeps both, another option takes over, a second tap takes it off", () => {
  const both = pickAnswer(words([]), "A");
  expect(both).toMatchObject({ picked: ["A"], otherOn: true, other: "my own" });
  expect(pickAnswer(both, "B")).toMatchObject({ picked: ["B"], otherOn: true });
  expect(pickAnswer(both, "A")).toMatchObject({ picked: [], otherOn: true, other: "my own" });
  // Without words a second tap leaves it picked.
  expect(pickAnswer(pickAnswer(words([], ""), "A"), "A").picked).toEqual(["A"]);
});

test("words on a design in its window: the pick counts as his own only on the picked one, and only with real words", () => {
  const filled = words(["A"], "");
  const box = (other: string) => ({ other, marks: [] });
  expect(markAnswer(filled, box("mine"), false, "A")).toEqual({ picked: ["A"], otherOn: true, other: "mine", tapped: true });
  expect(markAnswer(filled, box("mine"), false, "B")).toEqual({ picked: [], otherOn: true, other: "mine" });
  expect(markAnswer(filled, box("mine"))).toEqual({ picked: [], otherOn: true, other: "mine" });
  expect(markAnswer(filled, box("  "), false, "A").tapped).toBeUndefined();
  expect(markAnswer(words(["A", "B"], ""), box("mine"), true, "A")).toEqual(words(["A", "B"], "mine"));
});

test("words on a design remember it once, until they are gone", () => {
  const box = (other: string) => ({ other, marks: [] });
  const b = wordsOn(markAnswer(words(["A"], ""), box("mine"), false, "B"), "B");
  expect(b).toEqual({ picked: [], otherOn: true, other: "mine", about: ["B"] });
  expect(wordsOn(markAnswer(b, box("mine too"), false, "B"), "B").about).toEqual(["B"]);
  expect(wordsOn(markAnswer(b, box("mine too"), false, "C"), "C").about).toEqual(["B", "C"]);
  expect(wordsOn(markAnswer(b, box("mine too")), undefined).about).toEqual(["B"]);
  // The key goes too, or the form would count as changed.
  for (const shown of ["B", undefined]) expect(wordsOn(markAnswer(b, box(" "), false, shown), shown)).not.toHaveProperty("about");
  expect(pickAnswer(b, "A").about).toEqual(["B"]);
});

test("pick-any: typing never touches the picks", () => {
  expect(typeAnswer(words(["A", "B"], ""), "mine", true)).toEqual(words(["A", "B"], "mine"));
});

// Back to the chat: the ticket panel's Outputs state and the reader's history entry together.
function fakeHistory() {
  const entries: unknown[] = [{ ckDepth: 1 }];
  let at = 0;
  const pops: (() => void)[] = [];
  let pending = 0;
  const h = {
    get state() { return entries[at]; },
    pushState(state: unknown) { entries.splice(at + 1); entries.push(structuredClone(state)); at++; },
    replaceState(state: unknown) { entries[at] = structuredClone(state); },
    go(n: number) {
      pending++;
      setTimeout(() => { pending--; at = Math.max(0, Math.min(entries.length - 1, at + n)); pops.forEach((f) => f()); }, 0);
    },
    /** go() steps not landed yet (tick waits for them). */
    get pending() { return pending; },
    back() { h.go(-1); },
    get length() { return entries.length; },
  };
  return { h, win: { addEventListener: (t: string, f: () => void) => { if (t === "popstate") pops.push(f); } } };
}
/** Waits a moment, then until every queued go() step has landed (a fixed wait alone is flaky on a busy machine, as
 *  in backEntry.test.ts). */
const tick = async () => {
  do await new Promise((r) => setTimeout(r, 5));
  while (env.h.pending > 0);
};
const g = globalThis as any;
const saved = { history: g.history, window: g.window };
let env: ReturnType<typeof fakeHistory>;
beforeEach(() => {
  env = fakeHistory();
  g.history = env.h;
  g.window = env.win;
  resetBackEntries();
});
afterEach(() => {
  g.history = saved.history;
  g.window = saved.window;
});

/** The panel as TicketDrawer drives it: the open reader holds one Back entry; closing it applies closeOutput. */
function panel() {
  let s = { tab: "chat", file: null as string | null, form: null as FormPreview | null };
  let closeEntry: (() => void) | null = null;
  const close = () => { s = closeOutput(s); };
  return {
    get state() { return s; },
    open(name: string, form: FormPreview | null) {
      s = openOutput(name, form);
      closeEntry = openBackEntry(close);
    },
    /** The reader's back button or Esc: closes, and its entry is gone right after. */
    backButton() { close(); closeEntry?.(); },
  };
}

test("Back from a preview opened from a form returns to the Chat tab and leaves no history entry behind", async () => {
  const p = panel();
  p.open("mockups/a.html", from(0));
  expect(p.state.tab).toBe("outputs");
  expect(env.h.length).toBe(2); // one entry: the reader's
  env.h.back(); // phone swipe or browser Back
  await tick();
  expect(p.state).toEqual({ tab: "chat", file: null, form: null });
  expect(layersOf(env.h.state)).toEqual([]);

  // The back button (or Esc) does the same and goes back over the entry itself.
  p.open("mockups/a.html", from(0));
  p.backButton();
  await tick();
  expect(p.state.tab).toBe("chat");
  expect(layersOf(env.h.state)).toEqual([]);
});

test("A file opened in Outputs itself still closes to the Outputs list", async () => {
  const p = panel();
  p.open("report.md", null);
  env.h.back();
  await tick();
  expect(p.state).toEqual({ tab: "outputs", file: null, form: null });
});

test("pick-any: \"None ...\" and a real answer exclude each other; words and other questions stay as they were", () => {
  const none = "None of these";
  expect(pickAnswer(words([none], ""), "Nuts", true).picked).toEqual(["Nuts"]);
  expect(pickAnswer(words(["Nuts", "Milk"]), none, true)).toMatchObject({ picked: [none], otherOn: true, other: "my own" });
  expect(pickAnswer(words([none], ""), none, true).picked).toEqual([]);
  for (const l of ["None", "none, thanks", "Nothing.", "Neither of them"]) expect(pickAnswer(words(["Nuts"]), l, true).picked).toEqual([l]);
  // Another word that only starts the same is an answer like any other.
  for (const l of ["None-stick pan", "Nonetheless", "All of these"]) expect(pickAnswer(words(["Nuts"]), l, true).picked).toEqual(["Nuts", l]);
  expect(pickAnswer(words(["Nuts"], ""), none).picked).toEqual([none]);
});

test("a picture added on a design in the mockup window counts for that design", () => {
  const a = { picked: ["a"], otherOn: false, other: "" };
  expect(photosAnswer(a, ["/p"], false, "a")).toEqual({ ...a, tapped: true, photos: ["/p"], about: ["a"] });
  const other = photosAnswer(a, ["/p"], false, "b");
  expect(answerText(other)).toBe('On "b":');
  expect(photosAnswer(other, [], false)).toEqual({ picked: [], otherOn: false, other: "" });
});
