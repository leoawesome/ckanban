// Photos and files over a bad line, through the box itself (happy-dom): what stays, what goes up again by itself, what
// is named. The line is a stand-in for both fetch and XMLHttpRequest, so the same tests ran against the page of before
// 24 Dec 2026, where they failed. The rules of one upload, with a clock, are in steadyUpload.test.ts.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

type Try = { type: string; signal: { aborted: boolean }; answer(status: number, body: unknown): Promise<void>; cut(): Promise<void>; moved(): void };
let tries: Try[] = [];
let lineUp = true;
let saved = 0;
const url = (n: number, ext = "png") => `/api/attachments/${String(n).padStart(32, "0")}.${ext}`;
const settle = () => act(async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); });

globalThis.fetch = ((path: string, init?: RequestInit) => {
  if (path === "/api/attachments") return new Promise<Response>((yes, no) => {
    init?.signal?.addEventListener("abort", () => no(new DOMException("Aborted", "AbortError")));
    if (!lineUp) return no(new TypeError("Failed to fetch"));
    tries.push({ type: String((init!.headers as Record<string, string>)["content-type"]), signal: init!.signal!, moved() {},
      answer: async (status, body) => { yes(Response.json(body, { status })); await settle(); }, cut: async () => { no(new TypeError("Failed to fetch")); await settle(); } });
  });
  if (!lineUp) return Promise.reject(new TypeError("Failed to fetch"));
  return Promise.resolve(Response.json({ bytes: null, available: false }));
}) as typeof fetch;
class LineRequest {
  upload: { onprogress?: () => void } = {};
  onload?: () => void; onerror?: () => void; onabort?: () => void;
  status = 0; statusText = ""; responseText = "";
  headers: Record<string, string> = {};
  signal = { aborted: false };
  open() {}
  setRequestHeader(k: string, v: string) { this.headers[k] = v; }
  abort() { if (!this.signal.aborted) { this.signal.aborted = true; this.onabort?.(); } }
  send() {
    if (!lineUp) return void queueMicrotask(() => this.onerror?.());
    tries.push({ type: this.headers["content-type"], signal: this.signal, moved: () => this.upload.onprogress?.(),
      answer: async (status, body) => { this.status = status; this.responseText = JSON.stringify(body); this.onload?.(); await settle(); },
      cut: async () => { this.onerror?.(); await settle(); } });
  }
}
(globalThis as any).XMLHttpRequest = LineRequest;
(globalThis as any).EventSource = class { close() {} };

const { act, createElement, useRef, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useImagePaste } = await import("./imagePaste");
const { useImageField } = await import("./imageLabels");
const { AttachmentChips } = await import("../components/AttachmentChips");
const { boardDown } = await import("./boardDown");
const { usePersistentState } = await import("../hooks/usePersistentState");
const { loadSaved } = await import("./drafts");

let root: ReturnType<typeof createRoot>;
let images!: ReturnType<typeof useImagePaste>;
let text = "";
let files = "";
let setText!: (v: string) => void;
const box = () => document.querySelector("textarea")!;
/** New ticket: photos in the description, other files beside it, nothing kept outside the form. */
function Form() {
  const [note, setNote] = useState("Look at these");
  const [rest, setRest] = useState("");
  [text, files, setText] = [note, rest, setNote];
  images = useImagePaste(setNote, setRest);
  return createElement("textarea", { value: note, readOnly: true });
}
/** A chat: the draft and its uploads belong to the chat's key. */
function Chat({ id }: { id: string }) {
  const [draft, set] = usePersistentState<string>(id, () => "", () => false);
  text = draft;
  images = useImagePaste(set, "inline", { key: id, text: draft });
  return createElement("textarea", { value: draft, readOnly: true });
}
const show = (el: ReturnType<typeof createElement>) => act(async () => root.render(el));
const photo = (n: number) => new File([`photo ${n}`], `IMG_${n}.jpg`, { type: "image/jpeg" });
const pick = async (...all: File[]) => { act(() => images.pick(box(), all)); await settle(); };
const back = async () => { lineUp = true; act(() => boardDown.answered()); await settle(); };
const cutAll = async () => { lineUp = false; for (const t of tries.splice(0)) await t.cut(); };
const saveAll = async () => { while (tries.length) await tries.shift()!.answer(201, { url: url(++saved), path: "/x" }); };

beforeEach(() => {
  [tries, lineUp, saved] = [[], true, 0];
  localStorage.clear();
  sessionStorage.clear();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  boardDown.answered();
  document.body.innerHTML = "";
});

for (const [where, el] of [["New ticket", () => createElement(Form)], ["a chat", () => createElement(Chat, { id: "t_line" })]] as const) {
  test(`${where}: three photos, the line is cut and comes back: all three go up by themselves, in order`, async () => {
    await show(el());
    await pick(photo(0), photo(1), photo(2));
    expect(tries.length).toBe(3);
    await cutAll();
    // Still there as tiles, Send and Start stay off, nothing to read or press.
    expect(text.match(/!\[uploading image \d+…\]\(\)/g)?.length).toBe(3);
    expect(images.uploading).toBe(true);
    expect(images.error).toBeNull();
    await back();
    expect(tries.length).toBe(3);
    await saveAll();
    expect(text.endsWith([1, 2, 3].map((n) => `![image](${url(n)})`).join("\n"))).toBe(true);
    expect(images.uploading).toBe(false);
  });
}

test("✕ while it waits for the line takes the photo out, and it doesn't come back", async () => {
  await show(createElement(Form));
  await pick(photo(0), photo(1));
  await cutAll();
  const first = text.match(/!\[uploading image \d+…\]\(\)/)![0];
  act(() => images.remove(first));
  await settle();
  expect(text).not.toContain(first);
  expect(images.uploading).toBe(true);
  await back();
  expect(tries.length).toBe(1);
  await saveAll();
  expect(text).toBe(`Look at these\n![image](${url(1)})`);
  expect([images.uploading, images.error]).toEqual([false, null]);
});

test("a photo whose line was deleted by hand while it waited isn't sent again and doesn't hold Start", async () => {
  await show(createElement(Form));
  await pick(photo(0));
  await cutAll();
  act(() => setText("Only words"));
  await back();
  expect([tries.length, images.uploading, text, images.error]).toEqual([0, false, "Only words", null]);
});

test("closing the form ends what still waits", async () => {
  await show(createElement(Form));
  await pick(photo(0));
  await cutAll();
  await show(createElement("p"));
  await back();
  expect(tries.length).toBe(0);
});

test("a clear refusal fails at once, and every dropped file is named", async () => {
  await show(createElement(Form));
  await pick(photo(0), photo(1), new File(["x"], "notes.txt", { type: "text/plain" }), new File(["x"], "app.exe"));
  const [a, b, c] = tries.splice(0);
  await a.answer(413, { error: "too large (max 25 MB)" });
  await b.answer(415, { error: "this kind of file can't be added" });
  await c.answer(201, { url: url(9, "txt"), path: "/x" });
  expect(tries.length).toBe(0); // no second try
  for (const name of ["app.exe", "IMG_0.jpg: too large (max 25 MB)", "IMG_1.jpg: this kind of file can't be added"]) expect(images.error).toContain(name);
  expect(images.error!.match(/Not added/g)?.length).toBe(1);
  expect([text, files, images.uploading]).toEqual(["Look at these", `[notes.txt](${url(9, "txt")})`, false]);
});

test("another chat meanwhile: the photo goes up into its own chat; one refused there is named on return", async () => {
  await show(createElement(Chat, { key: "t_one", id: "t_one" }));
  await pick(photo(0), photo(1));
  await cutAll();
  await show(createElement(Chat, { key: "t_two", id: "t_two" }));
  expect(images.uploading).toBe(false);
  await back();
  expect(tries.length).toBe(2);
  await tries.shift()!.answer(201, { url: url(1), path: "/x" });
  await tries.shift()!.answer(413, { error: "too large (max 25 MB)" });
  expect(text).toBe("");
  expect(loadSaved<string>(localStorage, "t_one")).toContain(url(1));
  await show(createElement(Chat, { key: "t_one", id: "t_one" }));
  expect(text).toBe(`![image](${url(1)})`);
  expect(images.error).toBe("Not added: IMG_1.jpg: too large (max 25 MB). Attach the file again.");
  act(() => images.clearError());
  expect([images.error, images.uploading]).toEqual([null, false]);
});

const CUT = "This photo is incomplete. Pick it again, or send it as it is.";
for (const [where, el] of [["New ticket", Form], ["a chat", () => Chat({ id: "t_cut" })]] as const) {
  test(`${where}: a photo that arrived incomplete stays, says so on its own tile, and can be sent`, async () => {
    const Box = () => { const area = el(); return createElement("div", null, area, createElement(AttachmentChips, { text, images })); };
    await show(createElement(Box));
    await pick(photo(0), photo(1));
    await tries.shift()!.answer(201, { url: url(++saved, "jpg"), path: "/x", incomplete: true });
    await saveAll();
    const notes = [...document.querySelectorAll(".draft-photo-note")];
    expect(notes.map((n) => n.textContent)).toEqual([CUT]);
    expect(notes[0].parentElement!.querySelector("img")!.getAttribute("src")).toBe(url(1, "jpg"));
    expect(document.querySelectorAll(".draft-photo img").length).toBe(2);
    expect([images.uploading, images.error]).toEqual([false, null]);
    act(() => images.remove(`![image](${url(1, "jpg")})`));
    await settle();
    expect(document.querySelector(".draft-photo-note")).toBeNull();
  });
}

test("a PDF added at the caret shows its name while it goes up and after, and the caret stays behind it", async () => {
  function Labelled() {
    const [draft, set] = usePersistentState<string>("t_label", () => "Before after", () => false);
    const target = useRef<HTMLTextAreaElement>(null);
    text = draft;
    images = useImagePaste(set, "inline", { key: "t_label", text: draft, target });
    const field = useImageField(draft, target, images, true);
    return createElement("textarea", { ref: target, value: field.text, onChange: (e: { target: HTMLTextAreaElement }) => set(field.read(e.target.value)), onFocus: images.handlers.onFocus });
  }
  await show(createElement(Labelled));
  act(() => { box().focus(); box().setSelectionRange(6, 6); });
  await pick(new File(["x"], "cake-prices.pdf", { type: "application/pdf" }));
  expect(box().value).toBe("Before\n[Uploading cake-prices.pdf…]\n after");
  await tries.shift()!.answer(201, { url: url(7, "pdf"), path: "/x" });
  expect(box().value).toBe("Before\n[cake-prices.pdf]\n after");
  expect(box().selectionStart).toBe("Before\n[cake-prices.pdf]\n".length);
  expect(text).toBe(`Before\n[cake-prices.pdf](${url(7, "pdf")})\n after`);
});

test("the box around a field takes a dropped file, one that fell on the field only once, and nothing dragged from the page itself", async () => {
  function Around() {
    const [draft, set] = useState("Before after");
    const target = useRef<HTMLTextAreaElement>(null);
    text = draft;
    images = useImagePaste(set, "inline", { key: "t_zone", text: draft, target });
    return createElement("div", { id: "zone", ...images.zone }, createElement("p", null, "A message"), createElement("img"),
      createElement("textarea", { ref: target, value: draft, readOnly: true, ...images.handlers }));
  }
  await show(createElement(Around));
  const on = (what: string) => document.querySelector(what)!;
  const drag = async (kind: string, el: Element, types = ["Files"], files = [photo(1)]) => {
    const own: string[] = [];
    const e = Object.assign(new Event(kind, { bubbles: true, cancelable: true }), { relatedTarget: null,
      dataTransfer: { files, types, items: types.map((t) => ({ kind: t === "Files" ? "file" : "string" })), setData: (t: string) => { own.push(t); } } });
    await act(async () => { el.dispatchEvent(e); });
    return own;
  };
  const holders = () => text.match(/!\[uploading image \d+…\]\(\)/g)?.length ?? 0;
  // Nobody was in the field: the end. After that: where the cursor is.
  await drag("drop", on("p"));
  expect(text).toMatch(/^Before after\n!\[uploading image \d+…\]\(\)/);
  expect(holders()).toBe(1);
  await drag("drop", on("textarea"));
  expect(holders()).toBe(2);
  // A photo of the chat that is moved a little and let go: the browser hands it over as a file too.
  const own = await drag("dragstart", on("img"));
  await drag("dragover", on("p"), ["Files", ...own]);
  expect(images.dragOver).toBe(false);
  await drag("drop", on("p"), ["Files", ...own]);
  expect(holders()).toBe(2);
});
