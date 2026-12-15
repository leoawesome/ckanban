// Photo tiles under a message box in a browser-like page (happy-dom): tiles in text order next to file chips, a tap
// opens the viewer on that photo with arrows to the box's other photos, Esc closes it, ✕ removes the right line.
// React and the components load after the page exists (react-dom reads `window` when it loads), so they are imported below.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
// The file chip asks the board for its size: answer with nothing.
globalThis.fetch = (async () => new Response("{}", { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AttachmentChips } = await import("./AttachmentChips");

const a = `/api/attachments/${"a".repeat(32)}.png`;
const b = `/api/attachments/${"b".repeat(32)}.jpg`;
const pdf = `/api/attachments/${"c".repeat(32)}.pdf`;
const TEXT = `Photos from the customer\n![image](${a})\n[Quote.pdf](${pdf})\n![image](${b})\n![uploading image 4…]()`;

let unmount: (() => void) | null = null;
afterEach(() => {
  unmount?.();
  unmount = null;
  document.body.innerHTML = "";
});

function render(text: string, removed: string[] = []) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const images = { remove: (t: string) => removed.push(t) } as never;
  act(() => root.render(createElement(AttachmentChips, { text, images })));
  unmount = () => act(() => root.unmount());
  return host;
}

const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const title = () => dialog()?.querySelector("h3")?.textContent ?? null;
const shown = () => dialog()?.querySelector<HTMLImageElement>(".photo-stage img")?.getAttribute("src");
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });
const key = (target: EventTarget, k: string) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });

test("photos show as tiles in text order, next to the file chip; the uploading one is dimmed with a bar", () => {
  const host = render(TEXT);
  const row = host.querySelector(".draft-files")!;
  expect(Array.from(row.children).map((c) => c.className)).toEqual(["draft-photo", "file-card", "draft-photo", "draft-photo uploading"]);
  expect(Array.from(row.querySelectorAll(".draft-photo img")).map((i) => i.getAttribute("src"))).toEqual([a, b]);
  expect(row.querySelector(".draft-photo.uploading .file-bar")).not.toBeNull();
  expect(row.querySelector(".draft-photo.uploading button.draft-thumb")).toBeNull(); // nothing to open yet
});

test("a tap opens the viewer on that photo, the arrows step through the box's photos, Esc closes it", () => {
  const host = render(TEXT);
  const tiles = host.querySelectorAll<HTMLButtonElement>("button.draft-thumb");
  tiles[1].focus();
  click(tiles[1]);
  expect(title()).toBe("Photo 2 of 2");
  expect(shown()).toBe(b);
  key(document.activeElement ?? document.body, "ArrowRight");
  expect(shown()).toBe(a);
  click(dialog()!.querySelector(".photo-nav.next")!);
  expect(shown()).toBe(b);
  key(document.activeElement ?? document.body, "Escape");
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(tiles[1]);
});

test("✕ removes that photo's line, or cancels the upload", () => {
  const removed: string[] = [];
  const host = render(TEXT, removed);
  const xs = host.querySelectorAll<HTMLButtonElement>(".draft-photo-x");
  expect(xs[1].getAttribute("aria-label")).toBe("Remove photo 2");
  click(xs[1]);
  click(xs[2]);
  expect(removed).toEqual([`![image](${b})`, "![uploading image 4…]()"]);
});

test("no photos and no files: nothing shows", () => {
  expect(render("just words").innerHTML).toBe("");
});

test("the same photo twice: each tile opens at its own place", () => {
  const host = render(`![image](${a})\n![image](${a})`);
  click(host.querySelectorAll<HTMLButtonElement>("button.draft-thumb")[1]);
  expect(title()).toBe("Photo 2 of 2");
});

test("a tap that doesn't focus the tile (iPhone Safari) still brings focus back to it on close", () => {
  const host = render(TEXT);
  const tile = host.querySelectorAll<HTMLButtonElement>("button.draft-thumb")[0];
  (document.activeElement as HTMLElement | null)?.blur?.();
  click(tile);
  expect(dialog()).not.toBeNull();
  key(document.activeElement ?? document.body, "Escape");
  expect(document.activeElement).toBe(tile);
});
