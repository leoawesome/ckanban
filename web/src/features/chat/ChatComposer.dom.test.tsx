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
    expect(box().value.endsWith(photo ? "[Image 2]" : "[Uploading note.txt…]")).toBe(true);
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

const { Toaster } = await import("../../components/toast");
const PHOTO = (n: number) => `![image](/api/attachments/${String(n).repeat(32)}.png)`;
const CAKE = "[cake-prices.pdf](/api/attachments/dddddddddddddddddddddddddddddddd.pdf)";

/** A chat's box with the page's messages beside it; `sent` is what Send gives. */
function undoBox(sent: string[]) {
  return function Box({ id, start }: { id: string; start: string }) {
    const [draft, setDraft] = usePersistentState<string>(id, () => start, (v) => !v.trim());
    const target = useRef<HTMLTextAreaElement>(null);
    const images = useImagePaste(setDraft, "inline", { key: id, text: draft, target });
    return createElement("div", null, createElement(ChatComposer, {
      images, target, phone: false, field: {}, draft, setDraft, running: false, stopping: false, onStop: () => {},
      onSend: () => { sent.push(draft); setDraft(""); }, hint: null, context: null,
    }), createElement(Toaster));
  };
}
const area = () => document.querySelector("textarea")!;
const typeOver = (value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area(), value);
  area().setSelectionRange(value.length, value.length);
  area().dispatchEvent(new Event("input", { bubbles: true }));
});
const lines = () => [...document.querySelectorAll(".toast:not(.leaving) .toast-text")].map((e) => e.textContent);
const undo = () => act(async () => document.querySelector<HTMLButtonElement>(".toast:not(.leaving) .toast-action")!.click());
const sendIt = () => act(async () => document.querySelector<HTMLButtonElement>(".go-btn")!.click());

test("typing over a photo says so, and Undo puts it back so it is sent", async () => {
  const sent: string[] = [];
  const Box = undoBox(sent);
  await act(async () => root.render(createElement(Box, { key: "u1", id: "u1", start: PHOTO(1) })));
  await typeOver("H");
  expect(area().value).toBe("H");
  expect(lines()).toEqual(["Photo 1 removed"]);
  await typeOver("Hello");
  await undo();
  expect(area().value).toBe("Hello\n[Image 1]");
  expect(area().selectionStart).toBe(area().value.length);
  expect(document.activeElement).toBe(area());
  expect(lines()).toEqual([]);
  await sendIt();
  expect(sent).toEqual([`Hello\n${PHOTO(1)}`]);
  expect(lines()).toEqual([]);
});

test("files dropped at once or one after another share one line, and Undo brings all of them back", async () => {
  const Box = undoBox([]);
  await act(async () => root.render(createElement(Box, { key: "u2", id: "u2", start: `${PHOTO(1)}\n${PHOTO(2)}\n${CAKE}` })));
  expect(area().value).toBe("[Image 1]\n[Image 2]\n[cake-prices.pdf]");
  await typeOver("[Image 2]\n[cake-prices.pdf]");
  expect(lines()).toEqual(["Photo 1 removed"]);
  expect(area().value).toBe("[Image 1]\n[cake-prices.pdf]");
  await typeOver("[Image 1]");
  expect(lines()).toEqual(["2 files removed"]);
  await undo();
  expect(area().value).toBe("[Image 1]\n[Image 2]\n[cake-prices.pdf]");
  expect(loadSaved<string>(localStorage, "u2")).toBe(`${PHOTO(2)}\n${PHOTO(1)}\n${CAKE}`);
  await typeOver("[Image 1]\n[Image 2]");
  expect(lines()).toEqual(["Removed cake-prices.pdf"]);
  await undo();
});

test("the ✕ and Send say nothing, and another chat's Undo goes away with its box", async () => {
  const Box = undoBox([]);
  await act(async () => root.render(createElement(Box, { key: "u3", id: "u3", start: `${PHOTO(1)}\n${CAKE}` })));
  await act(async () => document.querySelector<HTMLButtonElement>(".draft-photo-x")!.click());
  expect([area().value, lines()]).toEqual(["[cake-prices.pdf]", []]);
  await sendIt();
  expect([area().value, lines()]).toEqual(["", []]);
  await act(async () => root.render(createElement(Box, { key: "u4", id: "u4", start: CAKE })));
  await typeOver("Hi");
  expect(lines()).toEqual(["Removed cake-prices.pdf"]);
  await act(async () => root.render(createElement(Box, { key: "u5", id: "u5", start: "" })));
  expect(lines()).toEqual([]);
});

test("a saved draft with files shows labels after a reload and is sent as it was", async () => {
  const sent: string[] = [];
  save(localStorage, "u6", `Look\n${CAKE}\n${PHOTO(1)}`);
  await act(async () => root.render(createElement(undoBox(sent), { key: "u6", id: "u6", start: "" })));
  expect(area().value).toBe("Look\n[cake-prices.pdf]\n[Image 1]");
  await sendIt();
  expect(sent).toEqual([`Look\n${CAKE}\n${PHOTO(1)}`]);
});

/** One change by the browser (cut, paste, Cmd+Z): the box's new text, and what is selected after it. */
const change = (value: string, from: number, to = from) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area(), value);
  area().setSelectionRange(from, to);
  area().dispatchEvent(new Event("input", { bubbles: true }));
});
/** Typed by hand at the end of the box, one letter after another. */
const typeAtEnd = async (words: string) => { for (const c of words) await typeOver(area().value + c); };
const showBox = async (id: string, start: string) => {
  const sent: string[] = [];
  await act(async () => root.render(createElement(undoBox(sent), { key: id, id, start })));
  return sent;
};

test("a photo's label cut and pasted elsewhere takes the photo along, and is sent from the new place", async () => {
  const sent = await showBox("b1", `${PHOTO(1)} Look here`);
  await change(" Look here", 0);
  expect(document.querySelectorAll(".draft-photo").length).toBe(0);
  await change(" Look [Image 1]here", 15);
  expect(document.querySelectorAll(".draft-photo").length).toBe(1);
  expect(area().selectionStart).toBe(15);
  await sendIt();
  expect(sent).toEqual([` Look ${PHOTO(1)}here`]);
});

test("the first of two photos cut and pasted before or after the other: each label stands for its own photo", async () => {
  await showBox("b2", `${PHOTO(1)}${PHOTO(2)}`);
  await change("[Image 2]", 0);
  expect(area().value).toBe("[Image 1]");
  await change("[Image 1][Image 1]", 9);
  expect(loadSaved<string>(localStorage, "b2")).toBe(`${PHOTO(1)}${PHOTO(2)}`);
  await change("[Image 2]", 0);
  await change("[Image 1][Image 1]", 18);
  expect(loadSaved<string>(localStorage, "b2")).toBe(`${PHOTO(2)}${PHOTO(1)}`);
  expect(area().value).toBe("[Image 1][Image 2]");
});

test("the first of two photos deleted, then the whole old text back: both, in the old order", async () => {
  const sent = await showBox("b3", `${PHOTO(1)}\n${PHOTO(2)}\nHi`);
  await change("\n[Image 2]\nHi", 0);
  await typeOver("\n[Image 1]\nHi there");
  await change("[Image 1]\n[Image 2]\nHi", 22);
  await sendIt();
  expect(sent).toEqual([`${PHOTO(1)}\n${PHOTO(2)}\nHi`]);
});

test("Cmd+Z after typing over a file and a photo brings both back, with the cursor behind them", async () => {
  const sent = await showBox("b4", `${CAKE}\n${PHOTO(1)}`);
  await change("[", 1);
  await change("[cake-prices.pdf]\n[Image 1]", 0, 27);
  expect([area().selectionStart, area().selectionEnd]).toEqual([27, 27]);
  await sendIt();
  expect(sent).toEqual([`${CAKE}\n${PHOTO(1)}`]);
});

test("a label comes back once: pasted again, or typed by hand, it is only words", async () => {
  const sent = await showBox("b5", `${PHOTO(1)}`);
  await change("", 0);
  await typeAtEnd("[Image 1]");
  expect(document.querySelectorAll(".draft-photo").length).toBe(0);
  await change("[Image 1][Image 1]", 18);
  await change("[Image 1][Image 1][Image 1]", 27);
  await sendIt();
  expect(sent).toEqual([`[Image 1]${PHOTO(1)}[Image 1]`]);
});

test("the words of the second of two labels typed by hand don't bring the first photo back", async () => {
  const sent = await showBox("b6", `${PHOTO(1)}\n${PHOTO(2)}`);
  await change("[Image 2]", 0);
  await typeAtEnd("\n[Image 2]");
  await sendIt();
  expect(sent).toEqual([`${PHOTO(2)}\n[Image 2]`]);
});

test("after Send, or in another chat, a pasted label attaches nothing", async () => {
  const sent = await showBox("b7", PHOTO(1));
  await change("", 0);
  await undo();
  await change("", 0);
  await typeOver("Hello");
  await sendIt();
  await change("[Image 1]", 9);
  await sendIt();
  expect(sent).toEqual(["Hello", "[Image 1]"]);
  // Taken out, put back with Undo, sent; the same box in another chat, without being built anew.
  const Box = undoBox(sent);
  save(localStorage, "b9", "");
  await act(async () => root.render(createElement(Box, { key: "same", id: "b8", start: PHOTO(2) })));
  await change("", 0);
  await undo();
  await sendIt();
  await change("[Image 1]", 9);
  await sendIt();
  expect(sent.slice(2)).toEqual([PHOTO(2), "[Image 1]"]);
  await act(async () => root.render(createElement(Box, { key: "same2", id: "b10", start: PHOTO(3) })));
  await change("", 0);
  await act(async () => root.render(createElement(Box, { key: "same2", id: "b9", start: "" })));
  await change("[Image 1]", 9);
  await sendIt();
  expect(sent.at(-1)).toBe("[Image 1]");
});

test("back by paste: the photo is there once, without an Undo left; Undo first, then paste: also once", async () => {
  const sent = await showBox("b11", `${PHOTO(1)}\nHi`);
  await change("\nHi", 0);
  await change("\nHi[Image 1]", 12);
  expect(lines()).toEqual([]);
  expect(loadSaved<string>(localStorage, "b11")).toBe(`\nHi${PHOTO(1)}`);
  await change("\nHi", 3);
  await undo();
  await change(`${area().value}[Image 1]`, area().value.length + 9);
  await sendIt();
  expect(sent).toEqual([`\nHi\n${PHOTO(1)}[Image 1]`]);
});

test("the ✕ is final: a pasted label doesn't bring that photo back", async () => {
  const sent = await showBox("b12", `${PHOTO(1)} Hi`);
  await act(async () => document.querySelector<HTMLButtonElement>(".draft-photo-x")!.click());
  await change(`[Image 1]${area().value}`, 9);
  await sendIt();
  expect(sent[0]).not.toContain("/api/attachments");
});

test("a photo cut out, another attached and sent: the first one's label attaches nothing after that", async () => {
  const sent = await showBox("b13", PHOTO(1));
  globalThis.fetch = (async (url: string) => Response.json(url === "/api/attachments" ? { url: `/api/attachments/${"4".repeat(32)}.png` } : { available: true })) as typeof fetch;
  await change("", 0);
  await act(async () => {
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, { clipboardData: { files: [new File(["a"], "a.png", { type: "image/png" })] } });
    area().dispatchEvent(paste);
  });
  for (let i = 0; i < 100 && area().value !== "[Image 1]"; i++) await act(() => new Promise<void>((r) => setTimeout(r, 5)));
  await act(async () => {});
  await sendIt();
  await change("[Image 1]", 9);
  await sendIt();
  expect(sent).toEqual([PHOTO(4), "[Image 1]"]);
});

test("a photo that came back and is taken out again counts once in the removed line", async () => {
  await showBox("b14", `${PHOTO(1)}${CAKE}`);
  await change("[cake-prices.pdf]", 0);
  await change("[Image 1][cake-prices.pdf]", 0, 9);
  await change("[cake-prices.pdf]", 0);
  expect(lines()).toEqual(["Photo 1 removed"]);
  await change("[cake-prices.pdf][Image 1]", 26);
  await change("[Image 1]", 0);
  expect(lines()).toEqual(["Removed cake-prices.pdf"]);
  await undo();
  expect(area().value).toBe("[Image 1]\n[cake-prices.pdf]");
});

test("the removed line goes once the photo is back by itself, and names only what is still missing", async () => {
  await showBox("b15", PHOTO(1));
  await change("", 0);
  expect(lines()).toEqual(["Photo 1 removed"]);
  await change("[Image 1]", 9);
  expect(lines()).toEqual([]);

  const sent = await showBox("b16", `${PHOTO(1)}\n${CAKE}`);
  await change("", 0);
  expect(lines()).toEqual(["2 files removed"]);
  await change("[Image 1]", 9);
  expect(lines()).toEqual(["Removed cake-prices.pdf"]);
  await undo();
  expect(lines()).toEqual([]);
  await sendIt();
  expect(sent).toEqual([`${PHOTO(1)}\n${CAKE}`]);

  // The other way round: the photo is what is missing.
  await showBox("b17", `${PHOTO(1)}\n${CAKE}`);
  await change("", 0);
  await change("[cake-prices.pdf]", 17);
  expect(lines()).toEqual(["Photo 1 removed"]);
  await change("[cake-prices.pdf][Image 1]", 26);
  expect(lines()).toEqual([]);
});

test("the shorter removed line keeps the time the first one had left", async () => {
  await showBox("b18", `${PHOTO(1)}\n${CAKE}`);
  const real = Date.now;
  await change("", 0);
  Date.now = () => real() + 6000;
  try {
    await change("[Image 1]", 9);
    expect(lines()).toEqual(["Removed cake-prices.pdf"]);
    Date.now = () => real() + 8500;
    // Its time is over, so a file dropped now starts a line of its own.
    await change("", 0);
    expect(lines()).toEqual(["Photo 1 removed"]);
  } finally { Date.now = real; }
});

test("the phone + menu opens a single-shot camera only with touch and leaves the photo in the draft", async () => {
  const { useState } = await import("react");
  const sent: string[] = [];
  function Box() {
    const [draft, setDraft] = useState("Keep this");
    const target = useRef<HTMLTextAreaElement>(null);
    return createElement(ChatComposer, {
      images: useImagePaste(setDraft), target, phone: true, field: {}, draft, setDraft,
      running: false, stopping: false, onStop: () => {}, onSend: () => sent.push(draft), hint: null, context: null,
    });
  }
  const click = (s: string) => act(async () => document.querySelector<HTMLButtonElement>(s)!.click());
  const clicks = new AbortController();
  const rows = () => [...document.querySelectorAll(".sheet-item")].map(b => b.textContent);
  const url = "/api/attachments/0123456789abcdef0123456789abcdef.png";
  globalThis.fetch = (async () => Response.json({ url })) as unknown as typeof fetch;
  Object.defineProperty(window.navigator, "maxTouchPoints", { value: 0, configurable: true });
  try {
    act(() => window.happyDOM.setInnerWidth(390));
    await act(async () => root.render(createElement(Box)));
    await click(".add-pick");
    expect(rows()).toEqual(["Photo", "File"]);
    expect(document.querySelector("input[capture]")).toBeNull();
    Object.defineProperty(window.navigator, "maxTouchPoints", { value: 1 });
    await act(async () => window.happyDOM.setInnerWidth(391));
    expect(rows()).toEqual(["Photo", "Camera", "File"]);
    expect(document.querySelector('input[accept="image/*"][multiple]:not([capture])')).toBeTruthy();
    const open = mock(() => {});
    document.addEventListener("click", e => {
      if ((e.target as Element).matches("input[capture]")) open();
    }, { capture: true, signal: clicks.signal });
    await click('.sheet-item[title="Take a photo"]');
    expect(open).toHaveBeenCalledTimes(1);
    const input = document.querySelector<HTMLInputElement>('input[capture="environment"]')!;
    expect(input.accept).toBe("image/*");
    expect(input.multiple).toBe(false);
    await act(async () => window.happyDOM.setInnerWidth(844));
    expect(document.querySelector(".add-pick")).toBeNull();
    Object.defineProperty(input, "files", { value: [new File(["x"], "cake.png", { type: "image/png" })] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(document.querySelector(".draft-photo img")?.getAttribute("src")).toBe(url);
    expect(document.querySelector("textarea")!.value).toContain("Keep this");
    expect(sent).toEqual([]);
  } finally {
    clicks.abort();
    Reflect.deleteProperty(window.navigator, "maxTouchPoints");
  }
});

function Actions({ draft = "", running = false, sending = false, uploading = false, aside = false, shared = false, send = () => {} }) {
  const images = useImagePaste(() => {}, "inline", { key: "actions", text: draft });
  return createElement(ChatComposer, {
    images: { ...images, uploading }, target: useRef<HTMLTextAreaElement>(null), phone: true,
    field: { placeholder: "Steer System Architect…" }, draft, setDraft: () => {},
    speechDraft: shared ? undefined : () => {}, running, stopping: false, onStop: () => {}, onSend: send,
    sendOff: sending, hint: null, context: null, aside: aside ? { off: () => {}, busy: sending } : null,
  });
}
const showActions = (props: Parameters<typeof Actions>[0]) => act(() => root.render(createElement(Actions, props)));
const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>(".composer-actions button"));

test("one action for the draft, plus Stop only while working with an empty box", () => {
  const labels = (props: Parameters<typeof Actions>[0]) => {
    showActions(props);
    return buttons().map(b => b.getAttribute("aria-label"));
  };
  expect(labels({})).toEqual(["Speak your message"]);
  for (const draft of ["hello", "![image](/api/attachments/0123456789abcdef0123456789abcdef.png)", "[file](/api/attachments/0123456789abcdef0123456789abcdef.txt)"]) {
    expect(labels({ draft })).toEqual(["Send"]);
    expect(labels({ draft, running: true })).toEqual(["Send"]);
  }
  expect(labels({ running: true, draft: " " })).toEqual(["Speak your message", expect.stringMatching(/^Stop /)]);
  expect(labels({ running: true, aside: true })).toEqual(["Speak your message"]);
  expect(labels({ running: true, aside: true, draft: "why" })).toEqual(["Ask aside"]);
  expect(labels({ uploading: true, running: true })).toEqual(["Uploading…"]);
  expect(buttons()[0].disabled).toBe(true);
  for (const props of [{ sending: true }, { shared: true }]) {
    expect(labels(props)).toEqual([props.sending ? "Sending…" : "Send"]);
    expect(buttons()[0].disabled).toBe(true);
  }
});

test("a double tap on Send cannot open the microphone and keyboard focus survives", () => {
  let sent = false;
  showActions({ draft: "hi", send: () => { sent = true; } });
  const send = document.querySelector<HTMLButtonElement>(".go-btn.send")!;
  send.focus();
  act(() => send.click());
  expect(sent).toBe(true);
  showActions({});
  const mic = document.querySelector<HTMLButtonElement>(".speech-icon")!;
  act(() => mic.click());
  expect(!!document.querySelector(".speech-card, .speech-bar")).toBe(false);
  expect(document.activeElement === mic).toBe(true);
});

test("a long empty placeholder cannot wrap and inflate the measured row height", async () => {
  showActions({});
  expect(document.querySelector("textarea")!.getAttribute("rows")).toBe("1");
  const css = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
  const placeholder = css.match(/\.chat-composer > textarea::placeholder\s*\{[^}]*\}/)?.[0] ?? "";
  expect(placeholder).toContain("overflow: hidden");
  expect(placeholder).toContain("text-overflow: ellipsis");
  expect(css.match(/\.chat-composer > textarea:placeholder-shown\s*\{[^}]*\}/)?.[0] ?? "").toMatch(/white-space:\s*nowrap/);
});
