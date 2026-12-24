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
