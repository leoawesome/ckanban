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

test("a block without a language or marked text is a message that wraps; code and drawings keep their lines", () => {
  // After a sentence: happy-dom drops the <pre> of a reply that starts with one (Chrome doesn't).
  const wraps = (md: string) => render("Here it is:\n\n" + md).querySelector(".code-block")!.classList.contains("wraps");
  expect(wraps("```\nHi Kinza, thanks!\n```")).toBe(true);
  expect(wraps("```text\n各位好，謝謝大家\n```")).toBe(true);
  expect(wraps("    Four spaces in\n")).toBe(true);
  expect(wraps("```ts\nconst a = 1;\n```")).toBe(false);
  expect(wraps("```\nsrc\n├── menu\n└── home.ts\n```")).toBe(false);
});

test("Copy text gives a message's exact characters", async () => {
  const text = "Hi Kinza,\n\n  two  spaces,\ta tab and 各位好 <b>&amp;</b>\n\nBest";
  let got = "";
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => { got = t; } } });
  const host = render("Here it is:\n\n```\n" + text + "\n```");
  await act(async () => host.querySelector<HTMLButtonElement>(".code-copy")!.click());
  expect(got).toBe(text);
});
