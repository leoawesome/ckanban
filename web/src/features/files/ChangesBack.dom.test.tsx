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
