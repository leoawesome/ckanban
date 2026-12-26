// The bar after a Rewind: it names the newer copies that stay elsewhere, and its button asks for them with one chat message.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { UndoInfo } from "./MessageActions";
import type { Pending } from "../../lib/pendingBubbles";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { act, createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UndoBar, undoFromState } = await import("./MessageActions");
const { useChatSend } = await import("./useChatSend");

const stays = { project: ["site/picnic.html"], outputs: ["picnic.html"] };
const info: UndoInfo = { messages: 2, files: 1, stays, draft: null };
let sent: { body: any; reply: (r: Response) => void }[] = [];
const errors: string[] = [];
let draft = "", root: ReturnType<typeof createRoot>;
/** The bar with the chat's real Send under it. */
function Page({ first, off = null }: { first: UndoInfo; off?: string | null }) {
  const [undo, setUndo] = useState<UndoInfo | null>(first);
  const [text, setDraft] = useState<any>({ typed: "make it yellow" });
  const [, setPending] = useState<Pending[]>([]);
  draft = text.typed ?? text;
  const { send } = useChatSend({ commands: null, draft: text, images: { clearError() {} } as any, onError: m => errors.push(m), running: false, setDraft, setPending, setUndo,
    setUndone() {}, slug: "b", stickToBottom: { current: true }, stopping: false, ticket: { id: "t1" } as any });
  return undo && createElement(UndoBar, { info: undo, off, undo: async () => { throw new Error("not asked"); }, putBack: t => send(t, { draft: false, bar: true }), onUndone() {}, onError() {} });
}
const show = (first: UndoInfo, off?: string) => act(async () => root.render(createElement(Page, { first, off })));
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>(".undo-bar button")];
const press = (name: string) => act(async () => { buttons().find(b => b.textContent === name)!.click(); });
beforeEach(() => {
  sent = [];
  errors.length = 0;
  globalThis.fetch = ((_: string, init?: RequestInit) => new Promise<Response>(reply => sent.push({ body: JSON.parse(String(init?.body)), reply }))) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; localStorage.clear(); });

test("one message goes out; the button is off meanwhile, the bar goes once it is in, and the words in the box stay", async () => {
  await show(info);
  expect(document.querySelector(".undo-bar [role=status]")!.textContent).toBe("Rewound: 2 messages and 1 file went back in this ticket's copy. The newer picnic.html is still in your project folder and in Outputs.");
  await press("Put it back there too");
  expect(buttons().map(b => [b.textContent, b.disabled])).toEqual([["Sending…", true], ["Undo rewind", true]]);
  expect(sent).toHaveLength(1);
  expect(sent[0].body).toMatchObject({ typed: false });
  expect(sent[0].body.text).toContain("- my project folder: `site/picnic.html`\n- Outputs: `picnic.html`");
  await act(async () => { sent[0].reply(Response.json({ id: "t1", running: true })); await Bun.sleep(0); });
  expect(document.querySelector(".undo-bar")).toBeNull();
  expect(draft).toBe("make it yellow");
});

test("it doesn't go out: the bar and its button stay, and it can be sent again", async () => {
  await show(info);
  await press("Put it back there too");
  await act(async () => { sent[0].reply(Response.json({ error: "Disk is full" }, { status: 500 })); await Bun.sleep(0); });
  expect(errors).toEqual(["Disk is full"]);
  expect(buttons().map(b => [b.textContent, b.disabled])).toEqual([["Put it back there too", false], ["Undo rewind", false]]);
  await press("Put it back there too");
  expect(sent).toHaveLength(2);
});

test("nothing stays, chat only, or a rewind from before this was kept: today's bar without the button", async () => {
  const state = { available: true, blocked: null, messages: 2, files: 1, filesSaved: true };
  for (const first of [{ ...info, stays: undefined }, { ...info, files: 0, stays: { project: [], outputs: [] } }, undoFromState(state)!]) {
    await show(first);
    expect(buttons().map(b => b.textContent)).toEqual(["Undo rewind"]);
    expect(document.querySelector(".undo-bar")!.textContent).not.toContain("copy");
    await act(async () => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
  }
  // After a reload the board still says what stays.
  await show(undoFromState({ ...state, stays })!);
  expect(buttons()[0].textContent).toBe("Put it back there too");
});

test("while a reply runs both are off", async () => {
  await show(info, "Your teammate is working.");
  expect(buttons().map(b => b.disabled)).toEqual([true, true]);
});
