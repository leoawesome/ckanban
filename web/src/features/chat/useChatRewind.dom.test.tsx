// Rewind and Fork from here give a message's picture back as a picture, and Undo rewind still knows the box it filled.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { RewindResult, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { act, createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useChatRewind } = await import("./useChatRewind");
const { browserStore, draftKey, loadSaved } = await import("../../lib/drafts");

const PIC = "0123456789abcdef0123456789abcdef.png";
const sent = `Like this ![Image 1](/Users/x/my boards/red/attachments/${PIC})`;
const typed = `Like this ![Image 1](/api/attachments/${PIC})`;
globalThis.fetch = (async (_: string, init?: RequestInit) => Response.json(init?.method === "POST" ? { id: "t2", text: sent, ticket: { title: "Copy" }, warning: null } : { available: false })) as unknown as typeof fetch;

let hook: ReturnType<typeof useChatRewind>, draft = "";
const opened: string[] = [];
function Page({ start }: { start: string }) {
  const [text, setDraft] = useState(start);
  draft = text;
  hook = useChatRewind({
    composer: { current: null }, draft: text, onFilesChanged: undefined, onOpenTicket: (id) => { opened.push(id); }, queued: [], reload() {}, running: false,
    setDraft, setPage() {}, slug: "red", stickToBottom: { current: true }, ticket: { id: "t1" } as Ticket,
  });
  return null;
}
let root: ReturnType<typeof createRoot>;
const open = (start = "") => act(async () => { root = createRoot(document.body.appendChild(document.createElement("div"))); root.render(createElement(Page, { start })); });
afterEach(async () => { await act(async () => root.unmount()); });

for (const before of ["", "my next words"]) test(`a rewind fills the box with the picture; Undo puts "${before}" back`, async () => {
  await open(before);
  await act(async () => hook.rewound({ text: sent, messages: 1, files: 0, restored: 0, undo: true } as unknown as RewindResult));
  expect(draft).toBe(before ? `${typed}\n\n${before}` : typed);
  await act(async () => hook.undoRewound({ files: 0 }, "Back"));
  expect(draft).toBe(before);
});

test("a fork's box has the picture too", async () => {
  await open();
  await act(async () => { await hook.forkFrom("m1"); });
  expect(loadSaved<string>(browserStore(), draftKey("red", "t2"))).toBe(typed);
  expect(opened).toEqual(["t2"]);
});
