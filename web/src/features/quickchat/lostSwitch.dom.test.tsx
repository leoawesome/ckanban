// A switch in Floating chats that didn't reach the board says so; loading in the background while the board is away
// stays quiet, as the strip under the header says it once.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until } from "../../lib/pageWait";
import type { FloatingAi } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class extends EventTarget { close() {} } });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Toaster, dismissToast, toast } = await import("../../components/toast");
const { boardDown } = await import("../../lib/boardDown");
const { useFloatingAis } = await import("./useFloatingAis");
const { quiet } = await import("../../app/appState");

let up = true;
const ais = [{ id: "teammate:pip", name: "Pip", on: true }] as unknown as FloatingAi[];
globalThis.fetch = (async () => {
  if (!up) throw new TypeError("Failed to fetch");
  return Response.json({ ais });
}) as unknown as typeof fetch;
let floating: ReturnType<typeof useFloatingAis>;
function Page() {
  floating = useFloatingAis("b");
  return createElement(Toaster);
}
const lines = () => [...document.querySelectorAll(".toast.error:not(.leaving) .toast-text")].map((t) => t.textContent);
let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  up = true;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(Page));
  await until(() => floating?.ais);
});
afterEach(() => {
  for (const t of document.querySelectorAll<HTMLElement>(".toast")) dismissToast(Number(t.dataset.id));
  root.unmount();
  document.body.innerHTML = "";
  boardDown.answered();
});

test("a switch in Floating chats says it wasn't saved, and goes back", async () => {
  up = false;
  floating.save([{ ...ais[0], on: false }], ais);
  await until(() => lines().length > 0, 2000, "the message");
  expect(lines()).toEqual(["Couldn't save the floating chats: The board isn't answering."]);
  expect(floating.ais![0].on).toBe(true);
});

test("an urgent message still shows in that moment", async () => {
  boardDown.suspect();
  toast("Urgent: the oven is on", { tone: "error" });
  await until(() => lines().length > 0, 2000, "the message");
});

test("a background load that fails while the board is away shows no line; with the board there it does", async () => {
  up = false;
  boardDown.suspect();
  toast("Couldn't load more of Done", { tone: "error", quiet: true });
  await settled(20);
  expect(lines()).toEqual([]);
  up = true;
  boardDown.answered();
  toast("Couldn't load more of Done", { tone: "error", quiet: true });
  await until(() => lines().length === 1);
});

test("the page's own first loads stay quiet while the board is away", async () => {
  up = false;
  quiet(async () => { boardDown.suspect(); throw new Error("no answer"); }, "tool checks", () => {});
  await settled(3200);
  expect(lines()).toEqual([]);
}, 10_000);
