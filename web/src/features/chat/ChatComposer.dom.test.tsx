import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import { uploadOnFetch } from "../../lib/uploadOnFetch";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
uploadOnFetch();
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  fetch: async () => Response.json({ available: true }),
});
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement, useRef } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChatComposer } = await import("./ChatComposer");
const { useImagePaste } = await import("../../lib/imagePaste");
const root = createRoot(document.body.appendChild(document.createElement("div")));
afterAll(() => {
  act(() => root.unmount());
  return GlobalRegistrator.unregister();
});

test("the shared box switches from stop to send and only shows tools supplied by its chat", async () => {
  const actions: string[] = [];
  function Box({ ticket }: { ticket: boolean }) {
    const setDraft = () => {};
    return createElement(ChatComposer, {
      images: useImagePaste(setDraft), target: useRef<HTMLTextAreaElement>(null), phone: false,
      field: { "aria-label": "Message" }, draft: ticket ? "Change course" : "", setDraft,
      running: true, stopping: false, onStop: () => actions.push("stop"), onSend: () => actions.push("send"),
      hint: null, context: null, extra: ticket ? [{ label: "Mention", onSelect: () => actions.push("mention") }] : undefined,
    });
  }
  const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
  await act(async () => root.render(createElement(Box, { ticket: false })));
  expect(document.querySelector("textarea")?.getAttribute("rows")).toBe("1");
  await click(".go-btn.stop");
  await click(".more-btn");
  expect(document.querySelector('[role="menu"]')?.textContent).toContain("Screenshot");
  expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("Mention");
  await click(".more-btn");
  await act(async () => root.render(createElement(Box, { ticket: true })));
  await click(".go-btn.send");
  await click(".more-btn");
  await click('[role="menuitem"]:last-child');
  expect(actions).toEqual(["stop", "send", "mention"]);
});

const { usePersistentState } = await import("../../hooks/usePersistentState");
const { save, loadSaved } = await import("../../lib/drafts");
const { draftText } = await import("./useChatSend");
type Draft = import("./useChatSend").ChatDraft;

for (const ticket of [true, false]) {
  test(`${ticket ? "ticket" : "quick"} chat keeps the upload with the closed draft and recovers interrupted files`, async () => {
    const key = ticket ? "t_sample" : "chat-Alpha";
    const initial = "@jay Keep [notes](#upload-2) and ![image](/api/attachments/0123456789abcdef0123456789abcdef.png)";
    const store = (v: string) => ticket ? { typed: v, mentions: [{ handle: "jay", id: "a" }] } : v;
    let images!: ReturnType<typeof useImagePaste>;
    let text = "";
    function Box({ id }: { id: string }) {
      const [draft, set] = usePersistentState<Draft>(id, () => "", () => false);
      text = draftText(draft);
      images = useImagePaste(next => set(prev => store(typeof next === "function" ? next(draftText(prev)) : next)), "inline", { key: id, text });
      return createElement("textarea", { value: text, readOnly: true });
    }
    const show = (id: string) => act(() => { root.render(createElement(Box, { key: id, id })); });
    save(localStorage, key, store(initial + "\n![uploading image 9…]()\n[Uploading a.txt…](#upload-3)\n![uploading image 8…](\n[Uploading b.txt…](#upload-4"));
    show(key);
    expect(text).toBe(initial);
    expect(images.error).toContain("again");
    act(() => images.clearError());
    let finish!: (r: Response) => void;
    globalThis.fetch = (() => new Promise<Response>(r => { finish = r; })) as typeof fetch;
    await act(async () => images.pick(document.querySelector("textarea")!, [new File(["a"], "a.txt", { type: "text/plain" })]));
    expect(images.uploading).toBe(true);
    show("Bravo");
    expect(images.uploading).toBe(false);
    show(key);
    expect(images.uploading).toBe(true);
    show("Bravo");
    const url = "/api/attachments/0123456789abcdef0123456789abcdef.txt";
    await act(async () => finish(Response.json({ url })));
    expect(text).toBe("");
    expect(loadSaved(localStorage, key)).toEqual(store(initial + "\n[a.txt](" + url + ")"));
    show(key);
    expect(images.uploading).toBe(false);
  });
}

for (const ticket of [true, false]) for (const photo of [true, false]) {
  test(`${ticket ? "ticket" : "quick"} chat blocks Send after editing a pending ${photo ? "photo" : "file"}`, async () => {
    const key = (ticket ? "t_note" : "chat-note") + photo;
    const initial = "Note [ok](#upload-1)\n![image](/api/attachments/0123456789abcdef0123456789abcdef.png)";
    const store = (v: string) => ticket ? { typed: v } : v;
    const sent: string[] = [];
    let images!: ReturnType<typeof useImagePaste>;
    let finish!: (response: Response) => void;
    globalThis.fetch = ((url: string) => url === "/api/attachments"
      ? new Promise<Response>(resolve => { finish = resolve; })
      : Promise.resolve(Response.json({ available: true }))) as unknown as typeof fetch;
    function Box({ id }: { id: string }) {
      const [draft, set] = usePersistentState<Draft>(id, () => store(initial), () => false);
      const text = draftText(draft);
      const target = useRef<HTMLTextAreaElement>(null);
      images = useImagePaste(next => set(prev => store(typeof next === "function" ? next(draftText(prev)) : next)), "inline", { key: id, text, target });
      return createElement(ChatComposer, {
        images, target, phone: false, field: {}, draft: text, setDraft: v => set(store(v)),
        running: false, stopping: false, onStop: () => {}, onSend: () => sent.push(text), hint: null, context: null,
      });
    }
    const show = (id: string) => act(async () => { root.render(createElement(Box, { key: id, id })); });
    const box = () => document.querySelector("textarea")!;
    const send = () => act(() => document.querySelector<HTMLButtonElement>(".go-btn")!.click());
    await show(key);
    const file = photo ? new File(["a"], "note.png", { type: "image/png" }) : new File(["a"], "note.txt", { type: "text/plain" });
    act(() => images.pick(box(), [file]));
    expect(box().value).toStartWith("Note [ok](#upload-1)\n[Image 1]\n");
    expect(box().value.endsWith(photo ? "[Image 2]" : ")")).toBe(true);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), box().value.slice(0, -1));
      box().dispatchEvent(new Event("input", { bubbles: true }));
    });
    send();
    expect(sent).toEqual([]);
    expect(images.interrupted).toBe(true);
    expect(box().value).toBe("Note [ok](#upload-1)\n[Image 1]");
    await show("other");
    expect(images.uploading || images.interrupted).toBe(false);
    await act(async () => finish(Response.json({ url: "/api/attachments/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png" })));
    expect(box().value).toBe("Note [ok](#upload-1)\n[Image 1]");
    await show(key);
    send();
    expect(sent).toEqual([]);
    act(() => images.clearError());
    send();
    expect(sent).toEqual([initial]);
  });
}
