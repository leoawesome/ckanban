import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { DiffFile, Ticket, TicketDiff } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { layersOf } = await import("../../app/backEntry");
const { Changes } = await import("./Changes");
const { reviewKey } = await import("../ticket/review");
const { save } = await import("../../lib/drafts");

const file = (path: string): DiffFile => ({
  path, status: "M", additions: 1, deletions: 0, binary: false, tooLarge: false,
  hunks: [{ header: "@@ -1 +1,2 @@", lines: [{ type: "ctx", text: "one", old: 1, new: 1 }, { type: "add", text: "two", old: null, new: 2 }] }],
});
const state = {
  diff: { files: [file("amber.ts"), file("blue.ts")], additions: 2, deletions: 0 } as TicketDiff,
  error: null, loading: false, ignoreWs: false, setIgnoreWs: () => {}, reload: () => {},
};
const wide = innerWidth;
const size = (width: number) => (window as unknown as { happyDOM: { setViewport(v: { width: number }): void } }).happyDOM.setViewport({ width });
let root: ReturnType<typeof createRoot>;
const show = (compact = false) => act(async () => root.render(createElement(Changes, {
  slug: "red", ticket: { id: "one", worktree: "/copy" } as Ticket, state, compact, onSent: () => {}, onError: () => {},
})));
const open = () => act(async () => document.querySelectorAll<HTMLButtonElement>(".changes-file")[1].click());
const reading = () => document.querySelector(".changes-body.reading .diff-file-path")?.textContent;
/** What the phone's Back does: the entry on top goes, and the page hears it. */
const back = (under: unknown) => act(async () => {
  history.replaceState(under, "");
  window.dispatchEvent(new Event("popstate"));
});
beforeEach(() => {
  localStorage.clear();
  history.replaceState(null, "");
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  size(wide);
});

test("phone: Back in an opened file returns to the list, and the list has no entry of its own", async () => {
  size(390);
  await show();
  expect(layersOf(history.state)).toHaveLength(0);
  await open();
  expect(reading()).toBe("blue.ts");
  expect(layersOf(history.state)).toHaveLength(1);
  await back(null);
  expect(reading()).toBeUndefined();
  expect(document.querySelectorAll(".changes-file")).toHaveLength(2);
  // The next Back is the ticket's.
  expect(layersOf(history.state)).toHaveLength(0);
  // Again, for a second file.
  await open();
  expect(layersOf(history.state)).toHaveLength(1);
});

test("computer: neither the side column nor the wide view adds a step to the browser's Back", async () => {
  size(1280);
  await show(true);
  await open();
  expect(reading()).toBe("blue.ts");
  expect(layersOf(history.state)).toHaveLength(0);
  await act(async () => document.querySelector<HTMLButtonElement>(".changes-back")!.click());
  expect(reading()).toBeUndefined();
  await show();
  await open();
  expect(document.querySelector(".changes-back")).toBeNull();
  expect(layersOf(history.state)).toHaveLength(0);
});

test("computer: the next file's change starts at its top, and Refresh keeps the place in the same file", async () => {
  size(1280);
  await show();
  const box = () => document.querySelector(".changes-diff")!;
  box().scrollTop = 300;
  await show();
  expect(box().scrollTop).toBe(300);
  await open();
  expect(document.querySelector(".diff-file-path")?.textContent).toBe("blue.ts");
  expect(box().scrollTop).toBe(0);
});

test("Discard all asks before it deletes typed comments", async () => {
  size(1280);
  save(localStorage, reviewKey("red", "one"), [1, 2].map((n) => ({ id: `c_${n}`, path: "amber.ts", line: n, code: "one", text: `Words ${n}` })));
  await show();
  const button = (label: string, within: ParentNode = document) =>
    [...within.querySelectorAll("button")].find((b) => b.textContent!.startsWith(label))!;
  const press = (b: HTMLButtonElement) => act(async () => b.click());
  const typed = () => document.querySelectorAll(".cbox-text").length;
  const ask = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
  expect(typed()).toBe(2);
  await press(button("Discard all"));
  expect(typed()).toBe(2);
  expect(ask()?.querySelector("h3")?.textContent).toBe("Discard 2 comments?");
  await press(button("Cancel", ask()!));
  expect([typed(), !!ask()]).toEqual([2, false]);
  await press(button("Discard all"));
  await press(button("Discard", ask()!));
  expect([typed(), !!ask()]).toEqual([0, false]);
});

const click = (sel: string) => act(async () => document.querySelector<HTMLButtonElement>(sel)!.click());
const box = () => document.querySelector<HTMLTextAreaElement>(".editing textarea");
const type = (words: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), words);
  box()!.dispatchEvent(new Event("input", { bubbles: true }));
});
const escape = () => act(async () => { box()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
const key = reviewKey("red", "one");
const draft = key + ".draft.blue.ts";

test("phone: a draft survives Back, Files and remount without taking focus", async () => {
  size(390);
  await show();
  await open();
  await click('[data-line="2"]');
  expect(document.activeElement === box()).toBe(true);
  await type("Keep this");
  await back(null);
  await open();
  expect(box()?.value).toBe("Keep this");
  expect(document.activeElement === box()).toBe(false);
  await click(".changes-back");
  await open();
  expect(box()?.value).toBe("Keep this");
  await act(async () => root.render(null));
  await show();
  await open();
  expect(box()?.value).toBe("Keep this");
  expect(document.querySelector(".changes-tray, .changes-cmt-count")).toBeNull();
  await act(async () => box()!.focus());
  await type("");
  expect(localStorage.getItem(draft)).toBeNull();
  await escape();
  expect(box()).toBeNull();
  expect(reading()).toBe("blue.ts");
});

test("Escape outside a restored editor closes the file and keeps the draft", async () => {
  size(390);
  save(localStorage, draft, { line: 2, code: "two", text: "Keep", id: null });
  await show();
  await open();
  expect(box()?.value).toBe("Keep");
  const files = document.querySelector<HTMLButtonElement>(".changes-back")!;
  await act(async () => {
    files.focus();
    files.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(!!document.querySelector('[role="alertdialog"]')).toBe(false);
  expect(reading()).toBeUndefined();
  expect(document.querySelectorAll(".changes-draft")).toHaveLength(1);
  await open();
  expect(box()?.value).toBe("Keep");
});

test("the pen follows unfinished words separately from comment counts", async () => {
  size(1280);
  await show();
  await open();
  const pens = () => document.querySelectorAll(".changes-file.on .changes-draft").length;
  await click(".add-cmt");
  expect(pens()).toBe(0);
  await type("Keep");
  expect(pens()).toBe(1);
  await click(".editing .primary");
  expect(pens()).toBe(0);
  await click(".cbox button");
  await type("Changed");
  expect(pens()).toBe(1);
  await click(".editing button");
  await click('[role="alertdialog"] button.danger');
  expect(pens()).toBe(0);
  expect(document.querySelector(".changes-cmt-count")?.textContent).toBe("1");
});

test("Escape and Cancel protect changed words and return focus", async () => {
  size(390);
  await show();
  await open();
  await click('[data-line="2"]');
  await type("Still typing");
  await escape();
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Discard draft?");
  await click('[role="alertdialog"] button:not(.danger)');
  expect(document.activeElement === box()).toBe(true);
  await act(async () => document.querySelector<HTMLButtonElement>(".editing button")!.focus());
  await click(".editing button");
  await click('[role="alertdialog"] button:not(.danger)');
  expect(document.activeElement === box()).toBe(true);
  await click(".editing button");
  await click('[role="alertdialog"] button.danger');
  expect(box()).toBeNull();
  expect(localStorage.getItem(draft)).toBeNull();
  expect(reading()).toBe("blue.ts");
});

test("Edit and plus return to the draft, Discard all leaves it available as a new comment", async () => {
  size(1280);
  save(localStorage, key, [1, 2].map(line => ({ id: "c_" + line, path: "blue.ts", line, code: line === 1 ? "one" : "two", text: "Old" })));
  await show();
  await open();
  await click(".cbox button");
  await escape();
  expect(box()).toBeNull();
  await click(".cbox button");
  await type("Keep");
  for (const sel of [".cbox:not(.editing) button", '[data-line="2"]']) {
    await act(async () => box()!.blur());
    await click(sel);
    expect(box()?.value).toBe("Keep");
    expect(document.activeElement === box()).toBe(true);
  }
  await click(".changes-tray button");
  await click('[role="alertdialog"] button.danger');
  expect(box()?.value).toBe("Keep");
  await click(".editing .primary");
  expect(document.querySelector(".cbox-text")?.textContent).toBe("Keep");
  expect(localStorage.getItem(draft)).toBeNull();
});

test("draft follows moved code, then stays editable above missing lines", async () => {
  size(1280);
  await show();
  await open();
  await click('[data-line="2"]');
  await type("Move");
  const changed = async (text: string) => {
    const blue = file("blue.ts");
    blue.hunks[0].lines[1] = { type: "add", new: 8, old: null, text };
    await act(async () => root.render(createElement(Changes, {
      slug: "red", ticket: { id: "one", worktree: "/copy" } as Ticket,
      state: { ...state, diff: { ...state.diff, files: [blue] } }, onSent() {}, onError() {},
    })));
  };
  await changed("two");
  expect(box()?.getAttribute("aria-label")).toBe("Comment on line 8");
  await changed("different");
  expect(box()?.closest(".diff-orphans")).toBeTruthy();
  await click(".editing .primary");
  expect(document.querySelector(".diff-orphans .cbox-text")?.textContent).toBe("Move");
});

test("sending excludes unfinished edits and other files' drafts", async () => {
  size(1280);
  const { api } = await import("../../lib/api");
  const { setReview, chat } = api;
  let message = "";
  api.setReview = async () => ({} as Ticket);
  api.chat = (async (_s, _id, text) => { message = text; return {} as never; }) as typeof chat;
  try {
    await show();
    await click(".add-cmt");
    await type("Amber draft");
    await open();
    await click(".add-cmt");
    await type("Ready");
    await click(".editing .primary");
    await click(".cbox button");
    await type("Blue draft");
    expect(document.querySelector(".changes-tray .primary")?.textContent).toContain("Send 1 comment");
    await click(".changes-tray .primary");
    expect(message).toContain("Ready");
    expect(message).not.toContain("draft");
    expect(box()?.value).toBe("Blue draft");
    await click(".editing .primary");
    expect(document.querySelector(".cbox-text")?.textContent).toBe("Blue draft");
    await click(".changes-file");
    expect(box()?.value).toBe("Amber draft");
  } finally { Object.assign(api, { setReview, chat }); }
});

test("invalid drafts are ignored and shared pages never read or write comments", async () => {
  size(1280);
  save(localStorage, draft, { line: 1, text: "Hidden", code: 4, id: null });
  await show();
  await open();
  expect(box()).toBeNull();
  await click(".add-cmt");
  await type("Private");
  const before = localStorage.getItem(draft);
  expect(before).toContain("Private");
  const { LookOnly } = await import("../../lib/lookOnly");
  await act(async () => root.render(createElement(LookOnly.Provider, { value: "Owner" }, createElement(Changes, {
    slug: "red", ticket: { id: "one" } as Ticket, state, onSent() {}, onError() {},
  }))));
  await open();
  expect(document.querySelector(".cbox, .add-cmt, .changes-draft")).toBeNull();
  expect(localStorage.getItem(draft)).toBe(before);
});
