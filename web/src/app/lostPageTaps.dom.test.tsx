// Two taps in App.tsx that failed without a word while the board didn't answer: a meeting from the Team page, and Less used.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");
const { dismissToast } = await import("../components/toast");
const { boardDown } = await import("../lib/boardDown");

const get = (s: string) => document.querySelector<HTMLElement>(s);
const button = (words: string, on = "button, [role=menuitem]") => [...document.querySelectorAll<HTMLElement>(on)].find((b) => b.textContent!.trim().startsWith(words));
const lines = () => [...document.querySelectorAll(".toast.error .toast-text")].map((t) => t.textContent);
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
let up = true;
beforeEach(async () => {
  up = true;
  history.pushState(null, "", "#/east");
  const day = new Date().toISOString();
  globalThis.fetch = (async (path: string) => {
    if (!up) throw new TypeError("Failed to fetch");
    const { pathname } = new URL(path, location.href);
    if (pathname === "/api/profiles") return Response.json(["east", "west"].map((slug) => ({ slug, name: slug === "west" ? "West shop" : "East", path: `/${slug}` })));
    if (pathname.endsWith("/tickets")) return Response.json({ tickets: [{ id: "t_one", title: "Opal", status: "review", tags: [], createdAt: day, updatedAt: day, body: "" }], doneTotal: 0 });
    if (pathname.endsWith("/huddle-templates")) return Response.json([{ name: "review", label: "Design review", description: "", source: "builtin", base: null, rounds: null, maxCostUsd: 5, roster: [] }]);
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  window.happyDOM.setInnerWidth(1280);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(".sortable-card, .card"));
});
afterEach(async () => {
  for (const t of document.querySelectorAll<HTMLElement>(".toast")) dismissToast(Number(t.dataset.id));
  await wait(() => !get(".toast"));
  root.unmount();
  document.body.innerHTML = "";
  boardDown.answered();
  globalThis.fetch = original;
});
const lose = () => { up = false; boardDown.suspect(); };

test("a meeting's ticket that couldn't be made from the Team page says so", async () => {
  get(".dock-team")!.click();
  (await wait(() => button("Squads", ".team-page button"))).click();
  (await wait(() => button("Design review", ".team-page button"))).click();
  const start = await wait(() => button("Start a meeting", ".tp-foot button"));
  lose();
  start.click();
  await wait(() => lines().length > 0);
  expect(lines()).toEqual(["Couldn't create the ticket: the board isn't answering."]);
});

test("a board that couldn't be moved to Less used says so", async () => {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "b", bubbles: true, cancelable: true }));
  (await wait(() => get('[aria-label="Options for West shop"], [aria-label*="West shop"][aria-haspopup]'))).click();
  const move = await wait(() => button("Move to Less used"));
  lose();
  move.click();
  await wait(() => lines().length > 0);
  expect(lines()).toEqual(["Couldn't move West shop to Less used: the board isn't answering."]);
});
