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
const openFile = mock(async () => ({ ok: true }));
const copy = mock(async () => {});
mock.module("../../lib/api", () => ({
  copy,
  api: {
    openFile,
    files: async () => ({ entries: [draft, approved].map(path => ({ path, name: path, type: "file" })) }),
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
          .toBe(latest === "pending" ? "Loading…" : latest === "failure" ? "Unavailable" : "Ready");
        expect(document.querySelector(".file-viewer-head .muted")?.textContent).toBe(latest === "success" ? "5 B" : undefined);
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
