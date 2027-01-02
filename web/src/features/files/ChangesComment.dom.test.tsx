import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { DiffFile } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

const { createElement } = await import("react");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const media = window.matchMedia.bind(window);
window.matchMedia = ((q: string) => q === "(pointer: coarse)" ? { matches: true, addEventListener() {}, removeEventListener() {} } : media(q)) as typeof window.matchMedia;
const { FileDiff } = await import("./Changes");

const file: DiffFile = {
  path: "notes.md", status: "M", additions: 2, deletions: 0, binary: false, tooLarge: false,
  hunks: [{ header: "@@ -1 +1,3 @@", lines: [
    { type: "ctx", text: "one", old: 1, new: 1 },
    { type: "add", text: "two", old: null, new: 2 },
    { type: "add", text: "three", old: null, new: 3 },
  ] }],
};

// Rows sit close together, so the editor names the line it comments on, also once the placeholder is gone.
test("the comment editor shows which line it is for", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(FileDiff, {
    file, comments: [], setComments: () => {}, sent: [], running: false, onMark: () => {}, onRemoveSent: () => {},
  })));
  const plus = document.querySelector<HTMLButtonElement>('.add-cmt[data-line="2"]')!;
  await act(async () => plus.click());
  const editor = document.querySelector(".cbox.editing")!;
  expect(editor.querySelector(".cbox-who")?.textContent).toBe("Comment on line 2");
  await act(async () => root.unmount());
});

test("touch hint only appears with a commentable line", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const show = (file: DiffFile) => act(async () => root.render(createElement(FileDiff, {
    file, comments: [], setComments() {}, sent: [], running: false, onMark() {}, onRemoveSent() {},
  })));
  await show(file);
  expect(document.querySelector(".diff-tap-hint")).toBeTruthy();
  const tap = (n: number) => act(async () => document.querySelectorAll<HTMLElement>(".dl:not(.dl-hunk)")[n].click());
  await tap(0);
  const box = document.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Keep");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => box.blur());
  await tap(1);
  expect(document.activeElement === box).toBe(true);
  expect(box.value).toBe("Keep");
  await show({ ...file, status: "D", hunks: [{ header: "@@", lines: [{ type: "del", old: 1, new: null, text: "gone" }] }] });
  expect(!!document.querySelector(".diff-tap-hint")).toBe(false);
  await act(async () => root.unmount());
});
