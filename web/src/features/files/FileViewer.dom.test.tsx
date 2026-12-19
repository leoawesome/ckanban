import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

mock.module("./PdfView", () => ({ PdfView: () => null }));
const actual = await import("../../lib/api/index");
const launches: PromiseWithResolvers<void>[] = [];
const openFile = mock((_slug: string, _path: string) => {
  const launch = Promise.withResolvers<void>();
  launches.push(launch);
  return launch.promise;
});
mock.module("../../lib/api", () => ({
  ...actual,
  api: {
    ...actual.api, openFile,
    ticketFile: async (_slug: string, _id: string, path: string) =>
      ({ path, root: "project", size: 9000000, tooLarge: path === "large.txt", content: null }),
  },
}));

const { act, createElement, useContext } = await import("react");
const { createRoot } = await import("react-dom/client");
const { FileLinkContext } = await import("../../lib/fileLinkContext");
const { FileLinksProvider } = await import("./FileViewer");

test("launch failures keep Download and manual retry, scoped to the current viewer", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let view!: (path: string) => void;
  function Trigger() {
    view = useContext(FileLinkContext)!.open;
    return null;
  }
  const alert = () => document.querySelector('[role="alert"]');
  const open = () => document.querySelector<HTMLButtonElement>(".output-binary button")!;
  try {
    await act(async () => root.render(createElement(FileLinksProvider, {
      slug: "demo", ticketId: "sample", panel: { current: null }, children: createElement(Trigger),
    })));
    await act(async () => view("sample.bin"));
    expect(launches).toHaveLength(0);
    for (const reason of ["No app", "Launch denied"]) {
      await act(async () => open().click());
      expect(openFile).toHaveBeenLastCalledWith("demo", "sample.bin");
      await act(async () => launches.shift()!.reject(new Error(reason)));
      expect(alert()?.textContent).toContain(reason);
      expect(document.querySelector("a")?.getAttribute("href"))
        .toBe("/api/profiles/demo/tickets/sample/file?raw=1&download=1&path=sample.bin");
      expect(open()).toBeTruthy();
    }
    await act(async () => open().click());
    const earlier = launches.shift()!;
    await act(async () => open().click());
    await act(async () => launches.shift()!.resolve());
    await act(async () => earlier.reject(new Error("Superseded")));
    expect(alert()).toBeNull();
    await act(async () => open().click());
    await act(async () => view("large.txt"));
    await act(async () => launches.shift()!.reject(new Error("Late")));
    expect(alert()).toBeNull();
    expect(document.body.textContent).toContain("too big");
    await act(async () => open().click());
    await act(async () => launches.shift()!.reject(new Error("Denied")));
    expect(open()).toBeTruthy();
    expect(alert()?.textContent).toContain("Denied");
    expect(openFile).toHaveBeenCalledTimes(6);
  } finally {
    act(() => root.unmount());
  }
});

test("phone file viewer gives Close and the whole download link a full tap target", async () => {
  const css = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
  const phone = css.split("@media (max-width: 720px) {").slice(1).map(block => block.split("\n}")[0]).join("\n");
  const rule = (selector: string) => phone.split(selector + " {")[1]?.split("}")[0] ?? "";
  const close = rule(".file-viewer .output-back");
  const download = rule(".file-viewer .output-binary a");
  expect(download).toContain("min-height: var(--tap)");
  expect(download).toContain("display: inline-flex");
  expect(download).toContain("white-space: nowrap");
  expect(close).toContain("min-width: var(--tap)");
  expect(close).toContain("min-height: var(--tap)");
});
