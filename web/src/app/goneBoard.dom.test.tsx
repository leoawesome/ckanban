// The address of a board that is gone says so and leads to the others; "No boards yet" is only for no boards.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { find, settled, until } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
const original = globalThis.fetch;
afterAll(() => { globalThis.fetch = original; return GlobalRegistrator.unregister(); });
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

// Browsers send hashchange when the user changes the address, not for the page's own replaceState; happy-dom for both.
let typed = false;
window.addEventListener("hashchange", (e) => { if (!typed) e.stopImmediatePropagation(); typed = false; });
const type = (hash: string) => { typed = true; location.hash = hash; };

let boards: string[];
globalThis.fetch = (async (url: string) => {
  const path = new URL(url, location.href).pathname;
  if (path === "/api/profiles") return Response.json(boards.map((slug) => ({ slug, name: slug.toUpperCase(), path: `/${slug}` })));
  if (path.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
  return new Promise(() => {});
}) as unknown as typeof fetch;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => { root?.unmount(); root = undefined; document.body.innerHTML = ""; localStorage.clear(); sessionStorage.clear(); });
async function open(hash: string, there = ["east", "west"]) {
  boards = there;
  history.replaceState(null, "", hash || "/");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await until(() => document.querySelector(".board, .empty h2"));
  await settled(50);
}
const says = () => document.querySelector(".empty h2")?.textContent ?? null;

test("opened with the address of a board that is gone: it says so, and the board list opens from there", async () => {
  await open("#/gone");
  expect(says()).toBe("This board isn't here any more");
  expect(document.querySelector(".empty")!.textContent).not.toContain("Create board");
  // The menu at the top has no board to name.
  expect(document.querySelector(".profile-select .select-value")!.textContent).toBe("Boards");
  document.querySelector<HTMLButtonElement>(".empty button")!.click();
  const list = await find(".board-switcher");
  expect([list.textContent!.includes("EAST"), list.textContent!.includes("WEST")]).toEqual([true, true]);
});

test("the address changes to a gone board while the page is open, and back to one that is there", async () => {
  await open("#/west");
  expect(says()).toBeNull();
  type("#/gone");
  await until(() => says() === "This board isn't here any more");
  type("#/east");
  await until(() => !says() && document.querySelector(".board"));
});

test("a plain address opens a board even when the one used last is gone; without boards it offers to create one", async () => {
  const { LAST_PROFILE } = await import("./appState");
  localStorage.setItem(LAST_PROFILE, "gone");
  await open("");
  expect([says(), location.hash]).toEqual([null, "#/east"]);
  root!.unmount();
  document.body.innerHTML = "";
  await open("#/gone", []);
  expect(says()).toBe("No boards yet");
});
