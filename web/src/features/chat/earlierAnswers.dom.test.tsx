// The chat of whoever sat at the desk before shows the user's own form answers as the chat does: without the AI's note.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const NOTE = " (not your pick: Lemon tart)";
const entries = [
  { uuid: "1", at: null, role: "user", kind: "text", text: `My answers:\n- Which cake? → Carrot cake${NOTE}` },
  { uuid: "2", at: null, role: "user", kind: "text", text: `I typed this${NOTE}` },
];
globalThis.fetch = (async (url: string) => Response.json(String(url).includes("/conversation") ? { entries, start: 0 } : {})) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { EarlierChat } = await import("./EarlierChat");

test("an earlier chat hides the note in form answers only", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(EarlierChat, { slug: "shop", ticketId: "t_1", earlier: 0, title: "Chat with @pip", onClose() {} })));
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const said = [...document.querySelectorAll(".earlier-bubble")].map((e) => e.textContent!);
  expect(said[0]).toContain("Carrot cake");
  expect(said[0]).not.toContain("not your pick");
  expect(said[1]).toContain(NOTE.trim());
  await act(async () => root.unmount());
});
