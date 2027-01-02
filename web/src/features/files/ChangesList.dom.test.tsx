// The Changes tab before a file is opened: which file is marked, and the way on when loading failed.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { DiffFile, Ticket, TicketDiff } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Changes } = await import("./Changes");

const file = (path: string): DiffFile => ({ path, status: "M", additions: 1, deletions: 0, binary: false, tooLarge: false, hunks: [] });
const loaded = {
  diff: { files: [file("amber.ts"), file("blue.ts")], additions: 2, deletions: 0 } as TicketDiff | null,
  error: null as string | null, loading: false, ignoreWs: false, setIgnoreWs: () => {}, reload: () => {},
};
const wide = innerWidth;
let root: ReturnType<typeof createRoot>;
const show = (width: number, state = loaded) => act(async () => {
  window.happyDOM.setInnerWidth(width);
  root.render(createElement(Changes, { slug: "red", ticket: { id: "one", worktree: "/copy" } as Ticket, state, onSent: () => {}, onError: () => {} }));
});
const marked = () => [...document.querySelectorAll(".changes-file.on")].map((e) => e.querySelector(".changes-file-name")!.textContent);
beforeEach(() => { root = createRoot(document.body.appendChild(document.createElement("div"))); });
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  window.happyDOM.setInnerWidth(wide);
});

test("phone: no file is marked before one was opened; back in the list, the opened one is", async () => {
  await show(390);
  expect(document.querySelectorAll(".changes-file")).toHaveLength(2);
  expect(marked()).toEqual([]);
  await act(async () => document.querySelectorAll<HTMLButtonElement>(".changes-file")[1].click());
  await act(async () => document.querySelector<HTMLButtonElement>(".changes-back")!.click());
  expect(marked()).toEqual(["blue.ts"]);
});

test("computer: the file shown beside the list is marked from the start", async () => {
  await show(1280);
  expect(marked()).toEqual(["amber.ts"]);
});

for (const width of [390, 1280]) {
  test(`${width}px: changes that didn't load say so and offer Retry`, async () => {
    let tries = 0;
    await show(width, { ...loaded, diff: null, error: "The board isn't answering.", reload: () => { tries++; } });
    const box = document.querySelector('[role="alert"]')!;
    expect(box.textContent).toContain("Couldn't load the changes: The board isn't answering.");
    const retry = box.querySelector("button")!;
    expect(retry.textContent).toBe("Retry");
    await act(async () => retry.click());
    expect(tries).toBe(1);
  });
}

const { api } = await import("../../lib/api");
const { useTicketDiff } = await import("./Changes");
const ticket = { id: "one", worktree: "/copy" } as Ticket;
function LiveChanges() {
  const state = useTicketDiff("red", ticket);
  return createElement(Changes, { slug: "red", ticket, state, onSent() {}, onError() {} });
}
const press = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
const toggle = async () => {
  await press('.changes-more button');
  await press('[role="menuitemcheckbox"]');
};
for (const width of [390, 1280]) {
  test(`${width}px: hiding spaces keeps the open file until it is really gone`, async () => {
    window.happyDOM.setInnerWidth(width);
    const original = api.diff;
    let paths = ["amber.ts", "blue.ts"];
    const path = width === 390 ? "blue.ts" : "amber.ts";
    api.diff = async (_, __, hide) => ({ ...loaded.diff!, files: paths.filter(p => !hide || p !== path).map(file) });
    try {
      await act(async () => root.render(createElement(LiveChanges)));
      if (width === 390) await press('[title="blue.ts"]');
      const name = () => document.querySelector(".diff-file-path")?.textContent;
      expect(name()).toBe(path);
      await toggle();
      expect(name()).toBe(path);
      expect(document.body.textContent).toContain("Only whitespace changes, hidden now.");
      await toggle();
      expect(name()).toBe(path);
      expect(document.body.textContent).not.toContain("hidden now");
      await toggle();
      paths = paths.filter(p => p !== path);
      await press('[aria-label="Refresh"]');
      expect(document.body.textContent).not.toContain("hidden now");
    } finally { api.diff = original; }
  });
}

test("all whitespace differs from a truly empty refresh", async () => {
  const original = api.diff;
  let empty = false;
  api.diff = async (_, __, hide) => hide || empty ? { ...loaded.diff!, files: [] } : loaded.diff!;
  try {
    await act(async () => root.render(createElement(LiveChanges)));
    await toggle();
    expect(document.body.textContent).toContain("Only whitespace changes");
    expect(document.body.textContent).not.toContain("No changes yet.");
    empty = true;
    await press('[aria-label="Refresh"]');
    expect(document.body.textContent).toContain("No changes yet.");
  } finally { api.diff = original; }
});
