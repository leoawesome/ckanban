import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { FileContent } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

const draft = "Draft.txt", approved = "Approved.txt";
const reads: ReturnType<typeof read>[] = [];
function read(path: string) {
  return { path, ...Promise.withResolvers<FileContent>() };
}
type Listing = { entries: { path: string; name: string; type: string }[]; more?: number };
const folders: { target: [string, string, string | null]; result: PromiseWithResolvers<Listing> }[] = [];
let deferFolders = false;
const openFile = mock(async () => ({ ok: true }));
const copy = mock(async () => {});
mock.module("../../lib/api", () => ({
  copy,
  api: {
    openFile,
    files: async (...target: [string, string, string | null]) => {
      if (!deferFolders) return { entries: [draft, approved].map(path => ({ path, name: path, type: "file" })) };
      const result = Promise.withResolvers<Listing>();
      folders.push({ target, result });
      return result.promise;
    },
    file: (_slug: string, path: string) => {
      const request = read(path);
      reads.push(request);
      return request.promise;
    },
  },
}));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { FilesView } = await import("./FilesView");
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  reads.length = 0;
  folders.length = 0;
  deferFolders = false;
  copy.mockClear();
  openFile.mockClear();
});

async function settle(request: ReturnType<typeof read>, fails: boolean, content: string) {
  await act(async () => {
    if (fails) request.reject(new Error(content));
    else request.resolve({ path: request.path, content, size: content.length, binary: false, tooLarge: false });
  });
}

for (const refresh of [false, true]) {
  for (const fails of [false, true]) {
    for (const latest of ["pending", "success", "failure"]) {
      test(`${refresh ? "refresh" : "open"} ignores late ${fails ? "error" : "content"} while latest is ${latest}`, async () => {
        root = createRoot(document.body.appendChild(document.createElement("div")));
        const render = (refreshSignal: number) => act(async () => {
          root.render(createElement(FilesView, { slug: "sample", narrow: true, refreshSignal }));
        });
        const click = (selector: string) => act(async () => { document.querySelector<HTMLButtonElement>(selector)!.click(); });
        await render(0);
        if (refresh) {
          await click('[data-path="Approved.txt"]');
          await settle(reads.shift()!, false, "original");
          await render(1);
          await render(2);
        } else {
          await click('[data-path="Draft.txt"]');
          await click('[aria-label="Back to the files"]');
          await click('[data-path="Approved.txt"]');
        }
        expect(reads.map(r => r.path)).toEqual([refresh ? approved : draft, approved]);
        if (latest !== "pending") await settle(reads[1], latest === "failure", latest === "failure" ? "Unavailable" : "Ready");
        await settle(reads[0], fails, "Outdated");
        expect(document.querySelector(".file-viewer-path")?.textContent).toBe(approved);
        expect(document.querySelector(".file-viewer-body .code-text, .file-viewer-body .empty")?.textContent)
          .toBe(latest === "pending" ? (refresh ? "original" : "Loading…") : latest === "failure" ? "Unavailable Retry" : "Ready");
        expect(document.querySelector(".file-viewer-head .muted")?.textContent).toBe(latest === "success" ? "5 B" : latest === "pending" && refresh ? "8 B" : undefined);
        await click('[aria-label="Copy path"]');
        await click('[aria-label="Open in default app"]');
        expect(copy).toHaveBeenCalledWith(approved);
        expect(openFile).toHaveBeenCalledWith("sample", approved, null);
      });
    }
  }
}

for (const phonePanel of [false, true]) {
  test(`narrow preview uses Back only in a phone panel (phonePanel=${phonePanel})`, async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    const props = { slug: "sample", narrow: true, refreshSignal: 0, phonePanel };
    await act(async () => root.render(createElement(FilesView, props)));
    const row = document.querySelector<HTMLButtonElement>('[data-path="Draft.txt"]')!;
    const before = history.state;
    await act(async () => row.click());
    if (!phonePanel) {
      expect(history.state).toEqual(before);
      return;
    }
    expect(history.state?.ckLayers).toHaveLength(1);
    await act(async () => {
      history.replaceState(before, "");
      window.dispatchEvent(new PopStateEvent("popstate", { state: before }));
    });
    await new Promise(requestAnimationFrame);
    expect(document.querySelector<HTMLElement>(".file-side")!.hidden).toBe(false);
    expect(row.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement === row).toBe(true);
  });
}

function directoryView() {
  deferFolders = true;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  return (refreshSignal: number, slug = "sample", ticket: string | null = null) =>
    act(async () => root.render(createElement(FilesView, { slug, ticket, refreshSignal })));
}

function listing(index: number, names: string[], more = 0, type = "file") {
  const { target: [, parent], result } = folders[index];
  return act(async () => result.resolve({
    entries: names.map(name => ({ name, path: parent ? parent + "/" + name : name, type })), more,
  }));
}

test("repeated root refresh keeps the latest rows, count and error until retry", async () => {
  const render = directoryView();
  await render(0);
  await render(1);
  await render(2);
  await listing(2, ["Current"], 7);
  await listing(0, ["Old"], 88);
  expect(document.body.textContent).toContain("Current");
  expect(document.body.textContent).toContain("7 more files");
  await act(async () => folders[1].result.reject(new Error("late")));
  expect(document.body.textContent).toContain("Current");
  await render(3);
  await render(4);
  await act(async () => folders[4].result.reject(new Error("Offline")));
  await listing(3, ["Old"]);
  expect(document.body.textContent).toContain("Offline");
  await render(5);
  await listing(5, ["Recovered"]);
  expect(document.body.textContent).toContain("Recovered");
  expect(document.body.textContent).not.toContain("more files");
  expect(folders.map(f => f.target)).toEqual(Array(6).fill(["sample", "", null]));
});

test("refresh tracks each expanded folder independently across collapse and reopen", async () => {
  const render = directoryView();
  const toggle = (name: string) => act(async () => document.querySelector<HTMLButtonElement>(`[data-path="${name}"]`)!.click());
  await render(0, "b", "t");
  await listing(0, ["A", "B"], 0, "dir");
  await toggle("A");
  await toggle("B");
  await render(1, "b", "t");
  await listing(3, ["A", "B"], 0, "dir");
  await toggle("A");
  await listing(5, ["Second"], 3);
  await listing(1, ["Stale"]);
  await toggle("A");
  expect(document.body.textContent).toContain("Loading…");
  await listing(4, ["First"], 2);
  await act(async () => folders[2].result.reject(new Error("late")));
  expect(folders.map(f => f.target)).toEqual(["", "A", "B", "", "A", "B"].map(p => ["b", p, "t"]));
  for (const label of ["First", "Second", "2 more files", "3 more files"]) expect(document.body.textContent).toContain(label);
});

test("a new board or ticket visit starts with its own root even with an unchanged refresh signal", async () => {
  const render = directoryView();
  await render(0, "a", "one");
  await render(0, "a", "two");
  await render(0, "b", "two");
  await render(0, "a", "two");
  expect(folders.map(f => f.target)).toEqual([["a", "", "one"], ["a", "", "two"], ["b", "", "two"], ["a", "", "two"]]);
  await listing(3, ["Current"]);
  await listing(1, ["Old"]);
  await listing(0, ["Older"]);
  await act(async () => folders[2].result.reject(new Error("late")));
  expect(document.body.textContent).toContain("Current");
});

test("an empty folder says so in one line, on a phone too, and has nothing to filter or pick", async () => {
  for (const narrow of [false, true]) {
    deferFolders = true;
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(FilesView, { slug: "b", refreshSignal: 0, narrow })));
    await act(async () => folders.at(-1)!.result.resolve({ entries: [] }));
    expect([narrow, document.querySelector(".files-view")!.textContent]).toEqual([narrow, "No files to show here."]);
    if (!narrow) act(() => root.unmount());
  }
});

test("opening a file on the computer without a connection says so, also while the strip holds back other errors", async () => {
  const { Toaster } = await import("../../components/toast");
  const { boardDown } = await import("../../lib/boardDown");
  const { NO_ANSWER } = await import("../../lib/boardDown");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement("div", null, createElement(FilesView, { slug: "sample", narrow: true, refreshSignal: 0 }), createElement(Toaster))));
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-path="Approved.txt"]')!.click(); });
  boardDown.suspect();
  openFile.mockImplementationOnce(async () => { throw new Error(NO_ANSWER); });
  await act(async () => { document.querySelector<HTMLButtonElement>('[aria-label="Open in default app"]')!.click(); });
  expect([...document.querySelectorAll(".toast.error .toast-text")].map((t) => t.textContent)).toEqual(["Couldn't open Approved.txt: the board isn't answering."]);
  boardDown.answered();
});

test("the next file opens at its first line; Refresh of the same file keeps the place and the words on screen", async () => {
  for (const narrow of [false, true]) {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    const render = (refreshSignal: number) => act(async () => root.render(createElement(FilesView, { slug: "sample", narrow, refreshSignal })));
    const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
    const box = () => document.querySelector(".file-viewer-body")!;
    await render(0);
    await click(`[data-path="${draft}"]`);
    await settle(reads.at(-1)!, false, "one\ntwo");
    box().scrollTop = 400;
    await render(1);
    // A real browser moves to the top as soon as the text is gone, so it stays until the new one is here.
    expect([narrow, box().scrollTop, box().querySelector(".code-text")?.textContent]).toEqual([narrow, 400, "one\ntwo"]);
    await settle(reads.at(-1)!, false, "one\ntwo\nthree");
    expect([narrow, box().scrollTop, box().querySelector(".code-text")?.textContent]).toEqual([narrow, 400, "one\ntwo\nthree"]);
    if (narrow) await click('[aria-label="Back to the files"]');
    await click(`[data-path="${approved}"]`);
    await settle(reads.at(-1)!, false, "other");
    expect([narrow, box().scrollTop]).toEqual([narrow, 0]);
    if (!narrow) act(() => root.unmount());
  }
});

test("Refresh also asks again for a folder that was open before and is closed now", async () => {
  const render = directoryView();
  const toggle = () => act(async () => document.querySelector<HTMLButtonElement>('[data-path="A"]')!.click());
  await render(0);
  await listing(0, ["A"], 0, "dir");
  await toggle();
  await listing(1, ["Old"]);
  await toggle();
  await render(1);
  await listing(2, ["A"], 0, "dir");
  await toggle();
  expect(folders.map((f) => f.target[1])).toEqual(["", "A", "", "A"]);
  await listing(3, ["Old", "New"]);
  expect(document.querySelector('[data-path="A/New"]')).toBeTruthy();
});
