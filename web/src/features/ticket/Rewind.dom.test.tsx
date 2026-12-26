import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import type { RewindPreview } from "./Rewind";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { RewindConfirm } = await import("./Rewind");

const ready: RewindPreview = { blocked: null, files: [{ status: "M", path: "receipt.ts" }], filesReason: null };
const reason = "Another ticket is editing this folder right now.";
const host = document.body.appendChild(document.createElement("div"));
const buttons = () => Array.from(host.querySelectorAll("button"), b => b.textContent);
const click = (name: string) => act(() => { Array.from(host.querySelectorAll("button")).find(b => b.textContent === name)!.click(); });
let root: ReturnType<typeof createRoot>;
afterEach(() => act(() => root.unmount()));

function open() {
  root = createRoot(host);
  const requests: { resolve: (p: RewindPreview) => void; reject: (e: Error) => void }[] = [];
  const applied: boolean[] = [];
  act(() => root.render(createElement(RewindConfirm, {
    later: 3,
    preview: () => new Promise<RewindPreview>((resolve, reject) => requests.push({ resolve, reject })),
    apply: async files => { applied.push(files); },
    onClose: () => root.render(null),
    onError: message => { throw new Error(message); },
  })));
  return { requests, applied };
}

for (const files of [ready.files, null]) {
  test(`blocked preview with ${files ? "changes" : "no files"} only offers retry and cancel`, async () => {
    const { requests, applied } = open();
    await act(async () => requests[0].resolve({ ...ready, blocked: reason, files }));
    expect(host.textContent).toContain(reason);
    expect(buttons()).toEqual(["Retry", "Cancel"]);
    expect(applied).toEqual([]);
  });
}

test("retry checks again, even after a second block and a network failure", async () => {
  const { requests, applied } = open();
  expect(buttons()).toEqual(["Cancel"]);
  for (let i = 0; i < 2; i++) {
    await act(async () => requests[i].resolve({ ...ready, blocked: reason + i }));
    expect(host.querySelector('[role="status"]')?.textContent).toContain(reason + i);
    expect(buttons()).toEqual(["Retry", "Cancel"]);
    click("Retry");
    expect(buttons()).toEqual(["Cancel"]);
    expect(requests).toHaveLength(i + 2);
  }
  await act(async () => requests[2].reject(new Error("Offline")));
  expect(host.textContent).toContain("Offline");
  expect(buttons()).toEqual(["Retry", "Cancel"]);
  click("Retry");
  await act(async () => requests[3].resolve(ready));
  expect(applied).toEqual([]);
  expect(host.textContent).toContain("Files you edited yourself");
  expect(buttons()).toEqual(["Rewind chat and files", "Chat only", "Cancel"]);
  await act(async () => { click("Chat only"); });
  expect(applied).toEqual([false]);
});

test("cancel ignores a late retry", async () => {
  const { requests, applied } = open();
  await act(async () => requests[0].resolve({ ...ready, blocked: reason }));
  click("Retry");
  click("Cancel");
  await act(async () => requests[1].resolve(ready));
  expect(host.textContent).toBe("");
  expect(applied).toEqual([]);
});

test("Quick chat only rewinds chat on explicit choice", async () => {
  const { requests, applied } = open();
  await act(async () => requests[0].resolve({ blocked: null, files: null, filesReason: "quick-chat" }));
  expect(buttons()).toEqual(["Rewind chat", "Cancel"]);
  expect(applied).toEqual([]);
  await act(async () => { click("Rewind chat"); });
  expect(applied).toEqual([false]);
});

test("Escape cancels a pending check and a late failure stays closed", async () => {
  const { requests, applied } = open();
  const panel = host.querySelector('[role="group"]')!;
  expect(document.activeElement).toBe(panel);
  act(() => { panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await act(async () => requests[0].reject(new Error("Late failure")));
  expect(host.textContent).toBe("");
  expect(applied).toEqual([]);
});

test("files need an explicit choice after an unblocked retry", async () => {
  const { requests, applied } = open();
  await act(async () => requests[0].resolve({ ...ready, blocked: reason }));
  click("Retry");
  await act(async () => requests[1].resolve(ready));
  expect(applied).toEqual([]);
  await act(async () => { click("Rewind chat and files"); });
  expect(applied).toEqual([true]);
});

function escape(target: Element, isComposing = false) {
  act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, isComposing })); });
}

for (const state of ["blocked", "failed"]) {
  test(`Escape on Retry cancels a ${state} preview without applying`, async () => {
    const { requests, applied } = open();
    await act(async () => {
      if (state === "blocked") requests[0].resolve({ ...ready, blocked: reason });
      else requests[0].reject(new Error("Offline"));
    });
    const retry = host.querySelector("button")!;
    expect(retry.textContent).toBe("Retry");
    escape(retry, true);
    expect(retry.isConnected).toBe(true);
    escape(retry);
    expect(host.textContent).toBe("");
    expect(applied).toEqual([]);
  });
}

test("a newer layer takes Escape first and a busy rewind stays open", async () => {
  const { useLayer } = await import("../../lib/layers");
  const { requests, applied } = open();
  await act(async () => requests[0].resolve(ready));
  const overlay = createRoot(document.createElement("div"));
  function Overlay() {
    useLayer(() => overlay.render(null));
    return null;
  }
  act(() => overlay.render(createElement(Overlay)));
  const panel = host.querySelector('[role="group"]')!;
  escape(panel);
  expect(panel.isConnected).toBe(true);
  act(() => overlay.unmount());
  await act(async () => { click("Chat only"); });
  expect(applied).toEqual([false]);
  escape(panel);
  expect(panel.isConnected).toBe(true);
});

test("once the question is there it comes into view, moving as little as possible; the same after a failed check", async () => {
  const moves: unknown[] = [];
  const real = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (o) { moves.push([this.className, o, this.textContent!.includes("Go back to before") || this.textContent!.includes("Offline")]); };
  try {
    const { requests } = open();
    expect(moves).toEqual([]);
    await act(async () => requests[0].reject(new Error("Offline")));
    await act(() => Bun.sleep(5));
    click("Retry");
    await act(async () => requests[1].resolve(ready));
    await act(() => Bun.sleep(5));
    expect(moves).toEqual(Array(2).fill(["rewind-confirm", { block: "nearest" }, true]));
  } finally {
    Element.prototype.scrollIntoView = real;
  }
});

test("the question names the newer copies that stay, only when files go back", async () => {
  const stays = { project: ["picnic.html"], outputs: ["picnic.html"] };
  const { requests } = open();
  await act(async () => requests[0].resolve({ ...ready, stays }));
  expect([...host.querySelectorAll("li")].map(li => li.textContent)).toEqual(["This message and 3 later ones are removed", "1 file changes back: receipt.ts", "The newer picnic.html stays in your project folder and in Outputs."]);
  act(() => root.unmount());
  const again = open();
  await act(async () => again.requests[0].resolve({ ...ready, files: [], stays }));
  expect(host.querySelectorAll("li")).toHaveLength(2);
});
