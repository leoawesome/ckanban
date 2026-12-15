// A sent photo in rendered markdown (happy-dom): a click opens the photo viewer, and a photo wrapped in a link
// doesn't also follow the link. React and the components load after the page exists, so they are imported below.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response("{}", { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Markdown } = await import("./Transcript");

const a = `/api/attachments/${"a".repeat(32)}.png`;

let unmount: (() => void) | null = null;
afterEach(() => {
  unmount?.();
  unmount = null;
  document.body.innerHTML = "";
});

function render(text: string) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(createElement(Markdown, { text })));
  unmount = () => act(() => root.unmount());
  return host;
}

test("a photo inside a link opens the viewer and doesn't also follow the link", () => {
  const host = render(`[![image](${a})](https://example.com/page)`);
  const img = host.querySelector<HTMLImageElement>("img.attachment")!;
  expect(img.closest("a")).not.toBeNull();
  const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
  act(() => { img.dispatchEvent(ev); });
  expect(document.querySelector(".photo-modal")).not.toBeNull();
  expect(ev.defaultPrevented).toBe(true);
});
