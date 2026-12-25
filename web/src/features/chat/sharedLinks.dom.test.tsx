// On the page of someone a ticket was shared with, a link into the board is plain text; other links and files stay.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "https://share.example/t/abcdefghi" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Nothing here goes out: the page's address isn't a real one.
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => Response.json({ error: "not found" }, { status: 404 })) as unknown as typeof fetch;
afterAll(() => { globalThis.fetch = realFetch; return GlobalRegistrator.unregister(); });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Markdown } = await import("./Transcript");
const { LookOnly } = await import("../../lib/lookOnly");

let unmount = () => {};
afterEach(() => { unmount(); document.body.innerHTML = ""; });

async function render(text: string, owner: string | null) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(LookOnly.Provider, { value: owner }, createElement(Markdown, { text }))));
  unmount = () => act(() => root.unmount());
  return host;
}
const hrefs = (el: HTMLElement) => [...el.querySelectorAll("a")].map((a) => a.getAttribute("href"));
const TEXT = [
  "[one](/bakery/t_20261224_cake)", "[two](#/bakery/t_20261224_cake)", "[three](http://127.0.0.1:4317/#/bakery/t_20261224_cake)",
  "[four](https://board.example/#/bakery/t_20261224_cake)", "[five](http://localhost:4317/)", "[six](https://bakery.example/prices)",
].join("\n\n");

test("the shared page keeps the words of a link into the board, without the link", async () => {
  const el = await render(TEXT, "Leo");
  expect(hrefs(el)).toEqual(["https://bakery.example/prices"]);
  expect(el.textContent).toContain("four");
});

test("a file someone added keeps its link on the shared page", async () => {
  const el = await render("[menu.pdf](/api/attachments/0a1b2c3d00004000800000000000000a.pdf)", "Leo");
  expect(hrefs(el).length).toBeGreaterThan(0);
});

test("the board keeps every link", async () => {
  expect(hrefs(await render(TEXT, null))).toHaveLength(6);
});
