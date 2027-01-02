// What a newcomer reads about tickets in one folder: only what is true.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const realFetch = globalThis.fetch;
afterAll(async () => {
  globalThis.fetch = realFetch;
  await GlobalRegistrator.unregister();
});

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { FolderShareNote } = await import("./FolderShareNote");
const { VersionHistoryOffer } = await import("./VersionHistoryOffer");

let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});
async function show(el: React.ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => { root!.render(el); });
  return host;
}

test("a card in a shared folder says what can happen, for any number of tickets", async () => {
  const host = await show(createElement(FolderShareNote, { path: "/tmp/cakes", offer: true, pending: false }));
  expect(host.textContent).toBe("These tickets change files in the same folder, so one can write over another's work. Turn on version history");
});

test("the offer promises a copy of their own only for new tickets", async () => {
  globalThis.fetch = (async () => Response.json({ git: true, repo: "plain" })) as unknown as typeof fetch;
  const host = await show(createElement(VersionHistoryOffer, { path: "/tmp/cakes" }));
  await act(() => Bun.sleep(350));
  expect(host.querySelector(".vh-offer > div")?.textContent)
    .toBe("Turn it on so new tickets can work on their own copy and you can undo any change. It stays on this computer; nothing is uploaded.");
});

test("returning to a folder with a saved request shows the wait without offering to turn it on again", async () => {
  globalThis.fetch = (async () => Response.json({ git: true, repo: "plain", pending: true })) as unknown as typeof fetch;
  const host = await show(createElement(VersionHistoryOffer, { path: "/tmp/cakes" }));
  await act(() => Bun.sleep(350));
  expect(host.textContent).toBe("Version history will turn on when the tickets working in this folder finish.");
  expect(host.querySelector("button")).toBeNull();
});
