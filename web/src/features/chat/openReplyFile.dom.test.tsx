// "Open" on a file under a reply, in the real chat: the reader over the chat, by the file's full path.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import type { Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class extends EventTarget { close() {} } });
const at = "2026-12-24T08:01:00.000Z";
const entries = [{ uuid: "a", role: "user", kind: "text", text: "Write it.", at: "2026-12-24T08:00:00.000Z" }, { uuid: "b", role: "assistant", kind: "text", text: "Written.", at }];
globalThis.fetch = (async (url: unknown) => String(url).includes("/outputs") ? Response.json([{ name: "README.md", size: 10, updatedAt: at }])
  : String(url).includes("/status") ? Response.json(null)
  : Response.json({ runs: [], files: [], options: [], start: 0, entries })) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Chat } = await import("./Chat");
const { FileLinkContext } = await import("../../lib/fileLinkContext");
const root = createRoot(document.body.appendChild(document.createElement("div")));
afterAll(() => {
  act(() => root.unmount());
  return GlobalRegistrator.unregister();
});

test("Open sends the full path, so a file of the same name in the project folder is never shown instead", async () => {
  const opened: string[] = [], outputs: string[] = [];
  const t = { id: "t_1", title: "Test", status: "review", sessionId: "s", body: "", outputDir: "/data/t_1/outputs" } as Ticket;
  await act(async () => root.render(createElement(FileLinkContext.Provider, { value: { find: async () => new Set<string>(), open: (p: string) => void opened.push(p) } },
    createElement(Chat, { slug: "board", ticket: t, tickets: [t], onOpenTicket: () => {}, onError: () => {}, onOpenOutput: (n: string) => void outputs.push(n) }))));
  await act(async () => document.querySelector<HTMLButtonElement>(".chat-file .view")!.click());
  expect(opened).toEqual(["/data/t_1/outputs/README.md"]);
  expect(outputs).toEqual([]);
});
