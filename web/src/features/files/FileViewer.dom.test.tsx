import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

mock.module("./PdfView", () => ({ PdfView: () => null }));
const actual = await import("../../lib/api/index");
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
/** What the board answers for a path, for the tests in which a file changes; the rest have the fixed answers below. */
const served = new Map<string, () => Promise<object>>();
const launches: PromiseWithResolvers<void>[] = [];
const openFile = mock((_slug: string, _path: string) => {
  const launch = Promise.withResolvers<void>();
  launches.push(launch);
  return launch.promise;
});
mock.module("../../lib/api", () => ({
  ...actual,
  api: {
    ...actual.api, openFile, macFile: () => old(),
    ticketFile: async (_slug: string, _id: string, path: string) => served.has(path) ? served.get(path)!() : path.startsWith("/out/")
      ? { path: path.slice("/out/sample/outputs/".length), root: "outputs", dir: "/out/sample/outputs", size: 9, tooLarge: path.endsWith("big.html"), content: path.endsWith("big.html") ? null : "words" }
      : path === "src/a.html" || path === "src/prices.pdf" ? { path, root: "project", dir: "/p", size: 9, tooLarge: false, content: "words" }
      : ({ path, root: "project", size: 9000000, tooLarge: path === "large.txt", content: null }),
    outputText: async (_slug: string, _id: string, name: string) => `whole ${name}`,
  },
}));

/** The board is older than the page, or doesn't take this browser for its owner's: the ticket's own routes answer. */
const old = async () => { throw Object.assign(new Error("not found"), { status: 404 }); };

const { act, createElement, useContext } = await import("react");
const { createRoot } = await import("react-dom/client");
const { FileLinkContext } = await import("../../lib/fileLinkContext");
const { FileLinksProvider } = await import("./FileViewer");

test("launch failures keep Download and manual retry, scoped to the current viewer", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let view!: (path: string) => void;
  function Trigger() {
    view = useContext(FileLinkContext)!.open;
    return null;
  }
  const alert = () => document.querySelector('[role="alert"]');
  const open = () => document.querySelector<HTMLButtonElement>(".output-binary button")!;
  try {
    await act(async () => root.render(createElement(FileLinksProvider, {
      slug: "demo", ticketId: "sample", panel: { current: null }, children: createElement(Trigger),
    })));
    await act(async () => view("sample.bin"));
    expect(launches).toHaveLength(0);
    for (const reason of ["No app", "Launch denied"]) {
      await act(async () => open().click());
      expect(openFile).toHaveBeenLastCalledWith("demo", "sample.bin");
      await act(async () => launches.shift()!.reject(new Error(reason)));
      expect(alert()?.textContent).toContain(reason);
      expect(document.querySelector("a")?.getAttribute("href"))
        .toBe("/api/profiles/demo/tickets/sample/file?raw=1&download=1&path=sample.bin");
      expect(open()).toBeTruthy();
    }
    await act(async () => open().click());
    const earlier = launches.shift()!;
    await act(async () => open().click());
    await act(async () => launches.shift()!.resolve());
    await act(async () => earlier.reject(new Error("Superseded")));
    expect(alert()).toBeNull();
    await act(async () => open().click());
    await act(async () => view("large.txt"));
    await act(async () => launches.shift()!.reject(new Error("Late")));
    expect(alert()).toBeNull();
    expect(document.body.textContent).toContain("too big");
    await act(async () => open().click());
    await act(async () => launches.shift()!.reject(new Error("Denied")));
    expect(open()).toBeTruthy();
    expect(alert()?.textContent).toContain("Denied");
    expect(openFile).toHaveBeenCalledTimes(6);
  } finally {
    act(() => root.unmount());
  }
});

test("phone file viewer gives Close, and it and Outputs the whole download link, a full tap target", async () => {
  const css = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
  const phone = css.split("@media (max-width: 720px) {").slice(1).map(block => block.split("\n}")[0]).join("\n");
  const rule = (selector: string) => phone.split(selector + " {")[1]?.split("}")[0] ?? "";
  const close = rule(".file-viewer .output-back");
  const download = rule("\n  .output-binary a");
  expect(download).toContain("min-height: var(--tap)");
  expect(download).toContain("display: inline-flex");
  expect(download).toContain("white-space: nowrap");
  expect(close).toContain("min-width: var(--tap)");
  expect(close).toContain("min-height: var(--tap)");
});

test("a file of Outputs has Back to the chat, Share and a page's new tab; Copy stays off the phone only where Share has it", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let view!: (path: string) => void;
  function Trigger() {
    view = useContext(FileLinkContext)!.open;
    return null;
  }
  const bar = () => [...document.querySelectorAll(".file-viewer .output-bar button")].map((b) => b.textContent!.trim() || b.getAttribute("aria-label"));
  const width = window.innerWidth;
  const show = async (path: string, w: number) => {
    (window as unknown as { happyDOM: { setViewport(v: object): void } }).happyDOM.setViewport({ width: w, height: 800 });
    await act(async () => root.render(createElement(FileLinksProvider, {
      key: `${path}${w}`, slug: "demo", ticketId: "sample", ticket: { id: "sample", outputDir: "/out/sample/outputs" } as never, back: "Chat",
      panel: { current: null }, children: createElement(Trigger),
    })));
    await act(async () => view(path));
    return bar();
  };
  try {
    expect(await show("/out/sample/outputs/sub/page.html", 1200)).toEqual(["Chat", "Comment", "Open in new tab", "Copy", "Share"]);
    expect(await show("/out/sample/outputs/sub/page.html", 390)).toEqual(["Chat", "Comment", "Open in new tab", "Share"]);
    expect(await show("/out/sample/outputs/notes.md", 390)).toEqual(["Chat", "Share"]);
    expect(await show("src/a.html", 390)).toEqual(["Chat", "Comment", "Open in new tab", "Copy"]);
    // A PDF's text is raw data: no Copy, with or without Share, at any width.
    expect(await show("/out/sample/outputs/prices.pdf", 1200)).toEqual(["Chat", "Share"]);
    expect(await show("/out/sample/outputs/prices.pdf", 390)).toEqual(["Chat", "Share"]);
    expect(await show("src/prices.pdf", 1200)).toEqual(["Chat"]);
    expect(await show("src/prices.pdf", 390)).toEqual(["Chat"]);
    // Bigger than what a project file may be: whole, as the Outputs tab shows it.
    await show("/out/sample/outputs/big.html", 1200);
    expect(document.querySelector("iframe")!.getAttribute("srcdoc")).toContain("whole big.html");
    await act(async () => document.querySelector<HTMLButtonElement>(".output-back")!.click());
    expect(document.querySelector(".file-viewer")).toBeNull();
  } finally {
    (window as unknown as { happyDOM: { setViewport(v: object): void } }).happyDOM.setViewport({ width, height: 800 });
    act(() => root.unmount());
  }
});

test("beside the ticket: Esc closes the file and not the ticket, another file takes its place, the keyboard comes back", async () => {
  const { useLayer } = await import("../../lib/layers");
  const { useRef } = await import("react");
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let left = 0;
  let isTop!: () => boolean;
  function Ticket({ width, view }: { width: number; view: string }) {
    const panel = useRef<HTMLElement>(null);
    isTop = useLayer(() => left++, { base: true });
    return createElement("aside", { ref: panel, className: "panel", tabIndex: -1 }, createElement(FileLinksProvider, {
      slug: "demo", ticketId: "sample", panel, ticketWidth: width, view, children: createElement(Rows),
    }));
  }
  function Rows() {
    const open = useContext(FileLinkContext)!.open;
    return ["a.md", "b.md"].map((n) => createElement("button", { key: n, id: n[0], onClick: () => open(`/out/sample/outputs/${n}`) }, n));
  }
  const draw = (width: number, view = "chat") => act(async () => root.render(createElement(Ticket, { width, view })));
  const row = (id: string) => document.getElementById(id) as HTMLButtonElement;
  const open = (id: string) => act(async () => { row(id).focus(); row(id).click(); });
  const file = () => document.querySelector(".file-viewer");
  const esc = () => act(async () => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  try {
    window.innerWidth = 1280;
    await draw(780);
    await open("a");
    expect(file()!.classList.contains("beside")).toBe(true);
    expect((file() as HTMLElement).style.width).toBe("452px");
    expect(document.activeElement!.className).toBe("output-body");
    // The ticket's own keys go on working.
    expect(isTop()).toBe(true);
    await open("b");
    expect(document.querySelectorAll(".file-viewer")).toHaveLength(1);
    expect(file()!.getAttribute("aria-label")).toBe("b.md");
    await esc();
    expect(file()).toBeNull();
    expect(left).toBe(0);
    expect(document.activeElement).toBe(row("b"));
    await esc();
    expect(left).toBe(1);
    // Room for it on another tab: it stays. A tab that takes the room (Changes): it gives way instead of covering it.
    await open("a");
    await draw(780, "outputs");
    expect(file()).not.toBeNull();
    await draw(1000, "changes");
    expect(file()).toBeNull();
    // The ticket made wider: over the ticket, and back beside it.
    await draw(780, "chat");
    await open("a");
    await draw(1000, "chat");
    expect(file()!.classList.contains("beside")).toBe(false);
    await draw(780, "chat");
    expect(file()!.classList.contains("beside")).toBe(true);
  } finally {
    act(() => root.unmount());
  }
});

test("without a ticket beside it (an earlier chat) the reader is as it was: over everything, a cross, Copy, no Share", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let view!: (path: string) => void;
  function Trigger() {
    view = useContext(FileLinkContext)!.open;
    return null;
  }
  try {
    window.innerWidth = 2000;
    await act(async () => root.render(createElement(FileLinksProvider, { slug: "demo", ticketId: "sample", panel: { current: null }, children: createElement(Trigger) })));
    await act(async () => view("/out/sample/outputs/notes.md"));
    const file = document.querySelector(".file-viewer")!;
    expect(file.classList.contains("beside")).toBe(false);
    expect(file.getAttribute("role")).toBe("dialog");
    expect([...file.querySelectorAll(".output-bar button")].map((b) => b.getAttribute("aria-label") ?? b.textContent!.trim())).toEqual(["Close", "Copy"]);
  } finally {
    act(() => root.unmount());
  }
});

test("a task's file is read from the task, not from the ticket that shows it", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let view!: (path: string, of?: string) => void;
  function Trigger() {
    view = useContext(FileLinkContext)!.open;
    return null;
  }
  try {
    await act(async () => root.render(createElement(FileLinksProvider, { slug: "demo", ticketId: "sample", panel: { current: null }, children: createElement(Trigger) })));
    await act(async () => view("/out/t_9/outputs/offer.png", "t_9"));
    expect(document.querySelector(".output-image img")!.getAttribute("src")).toContain("/tickets/t_9/file?");
    await act(async () => view("a.png"));
    expect(document.querySelector(".output-image img")!.getAttribute("src")).toContain("/tickets/sample/file?");
  } finally {
    act(() => root.unmount());
  }
});

test("a tapped alert closes a file on the phone; beside the ticket on a computer it stays", async () => {
  const { openAlert } = await import("../helper/push");
  const width = window.innerWidth;
  let view!: (path: string) => void;
  function Trigger() {
    view = useContext(FileLinkContext)!.open;
    return null;
  }
  try {
    for (const [w, stays] of [[390, false], [1200, true]] as const) {
      window.innerWidth = w;
      const root = createRoot(document.body.appendChild(document.createElement("div")));
      await act(async () => root.render(createElement(FileLinksProvider, { slug: "demo", ticketId: "sample", panel: { current: null }, children: createElement(Trigger) })));
      await act(async () => view("src/a.html"));
      expect(!!document.querySelector(".file-viewer")).toBe(true);
      await act(async () => openAlert("#/demo/t_other"));
      await act(async () => { await Bun.sleep(30); });
      expect(!!document.querySelector(".file-viewer")).toBe(stays);
      act(() => root.unmount());
    }
  } finally {
    window.innerWidth = width;
  }
});

test("a half-written comment: the cross, Escape in the page and another link ask first; an alert doesn't", async () => {
  const { openAlert } = await import("../helper/push");
  const { CK } = await import("./mockParts");
  const { FRAME_CLOSE } = await import("./Outputs");
  const width = window.innerWidth;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let view!: (path: string) => void;
  function Trigger() {
    view = useContext(FileLinkContext)!.open;
    return null;
  }
  const say = (data: unknown) => act(async () => {
    const e = new Event("message");
    Object.assign(e, { data });
    Object.defineProperty(e, "source", { value: document.querySelector("iframe")!.contentWindow });
    window.dispatchEvent(e);
  });
  const type = (text: string) => act(async () => {
    const el = document.querySelector<HTMLTextAreaElement>(".mc-note")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const part = { kind: "button", words: "Pay", near: "", selector: "#pay", key: "button|Pay|" };
  const write = async (text: string) => {
    await say({ ck: CK, type: "pick", rect: { x: 0, y: 0, w: 9, h: 9 }, part });
    if (text) await type(text);
  };
  const press = (label: string) => act(async () => { [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")].find((b) => b.textContent!.startsWith(label))!.click(); });
  const cross = () => act(async () => document.querySelector<HTMLButtonElement>(".file-viewer .output-back")!.click());
  const asks = () => document.querySelector("[role=alertdialog] h3")?.textContent ?? null;
  const shown = () => document.querySelector(".file-viewer")?.getAttribute("aria-label") ?? null;
  const note = () => document.querySelector<HTMLTextAreaElement>(".mc-note");
  try {
    window.innerWidth = 1280;
    await act(async () => root.render(createElement(FileLinksProvider, { slug: "demo", ticketId: "sample", panel: { current: null }, children: createElement(Trigger) })));
    await act(async () => view("src/a.html"));
    await write("Green");
    // Each way out asks, and Cancel goes back to the words with the keyboard in them.
    for (const way of [cross, () => say(FRAME_CLOSE), () => act(async () => view("/out/sample/outputs/page.html"))]) {
      await way();
      expect([asks(), shown(), note()?.value]).toEqual(["Discard draft?", "a.html", "Green"]);
      await press("Cancel");
      expect([asks(), shown(), note()?.value]).toEqual([null, "a.html", "Green"]);
      expect(document.activeElement).toBe(note());
    }
    // A link to the file that is open loses nothing.
    await act(async () => view("src/a.html"));
    expect([asks(), note()?.value]).toEqual([null, "Green"]);
    // Discard goes on to what was asked for.
    await act(async () => view("/out/sample/outputs/page.html"));
    await press("Discard");
    expect([asks(), shown(), note()]).toEqual([null, "page.html", null]);
    // Nothing typed: at once.
    await write("");
    await cross();
    expect([asks(), shown()]).toEqual([null, null]);
    // Also where the reader was closed with words in it: the next file opens without a question.
    await act(async () => view("src/a.html"));
    await write("Green");
    await cross();
    await press("Discard");
    expect([asks(), shown()]).toEqual([null, null]);
    await act(async () => view("/out/sample/outputs/page.html"));
    expect([asks(), shown()]).toEqual([null, "page.html"]);
    await cross();
    // An alert on the phone goes to its page as before.
    window.innerWidth = 390;
    await act(async () => view("src/a.html"));
    await write("Green");
    await act(async () => openAlert("#/demo/t_other"));
    await act(async () => { await Bun.sleep(30); });
    expect([asks(), shown()]).toEqual([null, null]);
  } finally {
    window.innerWidth = width;
    act(() => root.unmount());
  }
});

test("a file open beside its ticket is read again when the reply ends and when it is opened again", async () => {
  const { CK } = await import("./mockParts");
  const width = window.innerWidth;
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  let copied = "";
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => { copied = t; } } });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let view!: (path: string, of?: string) => void;
  function Trigger() {
    view = useContext(FileLinkContext)!.open;
    return null;
  }
  let reads = 0;
  const serve = (path: string, answer: () => object | Promise<object>) => served.set(path, async () => { reads++; return { path, root: "project", dir: "/p", size: 9, tooLarge: false, content: null, ...await answer() }; });
  const run = (running: boolean, id = "sample") => act(async () => { actual.showTicket("demo", { id, running } as never); await Bun.sleep(0); });
  const body = () => document.querySelector(".file-viewer .output-body")!;
  const warning = () => document.querySelector(".file-viewer [role=alert]")?.textContent ?? null;
  const open = (path: string, of?: string) => act(async () => { view(path, of); await Bun.sleep(0); });
  try {
    window.innerWidth = 1280;
    await act(async () => root.render(createElement(FileLinksProvider, { slug: "demo", ticketId: "sample", ticket: { id: "sample", running: true } as never, panel: { current: null }, children: createElement(Trigger) })));

    let words = "six jars";
    serve("notes.txt", () => ({ content: words, size: words.length }));
    await open("notes.txt");
    expect(body().textContent).toBe("six jars");
    body().scrollTop = 40;
    const drawn = body().firstChild;
    words = "nine jars";
    // Not at every step of the reply, only at its end.
    await run(true);
    expect([body().textContent, reads]).toEqual(["six jars", 1]);
    await run(false);
    expect([body().textContent, body().scrollTop, body().firstChild === drawn, reads]).toEqual(["nine jars", 40, true, 2]);
    // Later news of the ticket, or another ticket's end, reads nothing.
    await run(false);
    await run(true, "other");
    await run(false, "other");
    expect(reads).toBe(2);
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".file-viewer .output-bar button")].find((b) => b.textContent!.trim() === "Copy")!.click());
    expect(copied).toBe("nine jars");

    // Open on the open file reads it too. The answer that comes last to an older question doesn't count.
    const slow = Promise.withResolvers<object>();
    serve("notes.txt", () => slow.promise);
    await open("notes.txt");
    expect(body().textContent).toBe("nine jars");
    serve("notes.txt", () => ({ content: "ten jars" }));
    await open("notes.txt");
    await act(async () => { slow.resolve({ content: "older" }); await Bun.sleep(0); });
    expect(body().textContent).toBe("ten jars");

    // Can't be read any more: the text stays and it says so, until it can.
    serve("notes.txt", () => Promise.reject(new Error("no such file")));
    await run(true);
    await run(false);
    expect([body().textContent, warning()]).toEqual(["ten jars", "Couldn't read the file again: no such file"]);
    serve("notes.txt", () => ({ content: "ten jars" }));
    await open("notes.txt");
    expect([body().textContent, warning()]).toEqual(["ten jars", null]);

    // A page: a half-written comment stays while the page under it is new.
    let html = "<p>old price</p>";
    serve("price.html", () => ({ content: html }));
    await open("price.html");
    const frame = () => document.querySelector("iframe")!;
    await act(async () => {
      const e = new Event("message");
      Object.assign(e, { data: { ck: CK, type: "pick", rect: { x: 0, y: 0, w: 9, h: 9 }, part: { kind: "text", words: "old price", near: "", selector: "#price", key: "text|old price|" } } });
      Object.defineProperty(e, "source", { value: frame().contentWindow });
      window.dispatchEvent(e);
    });
    const note = () => document.querySelector<HTMLTextAreaElement>(".mc-note");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(note()!, "Make it green");
      note()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    html = "<p>new price</p>";
    await run(true);
    await run(false);
    expect(frame().getAttribute("srcdoc")).toContain("new price");
    expect([note()?.value, document.querySelector("[role=alertdialog]")]).toEqual(["Make it green", null]);
    await open("price.html");
    expect(note()?.value).toBe("Make it green");
    await act(async () => document.querySelector<HTMLButtonElement>(".file-viewer .output-back")!.click());
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")].find((b) => b.textContent === "Discard")!.click());

    // A task's file goes by the task's reply. A picture is fetched anew when its size changed, and always on Open.
    let size = 5;
    serve("cake.png", () => ({ size }));
    await open("cake.png", "t_9");
    const src = () => document.querySelector(".output-image img")!.getAttribute("src");
    const first = src();
    await run(true);
    await run(false);
    expect(src()).toBe(first);
    await run(true, "t_9");
    await run(false, "t_9");
    expect(src()).toBe(first);
    size = 6;
    await run(true, "t_9");
    await run(false, "t_9");
    const second = src();
    expect(second).not.toBe(first);
    await open("cake.png", "t_9");
    expect(src()).not.toBe(second);
  } finally {
    window.innerWidth = width;
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    served.clear();
    act(() => root.unmount());
  }
});

test("the line under the file says it is being changed, then that it is new, once each", async () => {
  const { LookOnly } = await import("../../lib/lookOnly");
  const width = window.innerWidth;
  let view!: (path: string, of?: string) => void, root!: ReturnType<typeof createRoot>;
  function Trigger() {
    view = useContext(FileLinkContext)!.open;
    return null;
  }
  let words = "six jars";
  let wait: Promise<void> | undefined;
  served.set("notes.txt", async () => { await wait; return { path: "notes.txt", root: "outputs", dir: "/p", size: words.length, tooLarge: false, content: words }; });
  const start = async (over: { ticketWidth?: number; running?: boolean; look?: string; of?: string } = {}) => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(LookOnly.Provider, { value: over.look ?? null } as never, createElement(FileLinksProvider, {
      slug: "demo", ticketId: "sample", ticket: { id: "sample", teammate: "claude", running: !!over.running } as never, ticketWidth: over.ticketWidth, panel: { current: null }, children: createElement(Trigger) }))));
    await act(async () => { view("notes.txt", over.of); await Bun.sleep(0); });
  };
  const stop = () => act(async () => root.unmount());
  const run = (running: boolean, id = "sample") => act(async () => { actual.showTicket("demo", { id, running } as never); await Bun.sleep(0); });
  const line = () => document.querySelector(".file-viewer-where")!.textContent;
  const said = () => document.querySelector(".file-viewer-where [role=status]")!.textContent;
  const usual = "in Outputs · read only";
  try {
    // Over the chat (a phone, or a narrow window).
    window.innerWidth = 390;
    await start();
    expect([line(), said()]).toEqual([usual, ""]);
    await run(true);
    expect([line(), said()]).toEqual(["@claude is working on it", "@claude is working on it"]);
    // No change in the text: the usual line, which isn't read out.
    await run(false);
    expect([line(), said()]).toEqual([usual, ""]);
    await run(true);
    words = "nine jars";
    // The usual line doesn't flash by while the file is read again.
    const slow = Promise.withResolvers<void>();
    wait = slow.promise;
    await run(false);
    expect(line()).toBe("@claude is working on it");
    await act(async () => { slow.resolve(); await Bun.sleep(0); });
    wait = undefined;
    expect([line(), said()]).toEqual(["New version, just now", "New version, just now"]);
    await run(false);
    expect(line()).toBe("New version, just now");
    await run(true);
    expect(line()).toBe("@claude is working on it");
    await stop();

    // Opened while the teammate works.
    await start({ running: true });
    expect(line()).toBe("@claude is working on it");
    await stop();

    // Beside the chat, which says who works: only the second one.
    window.innerWidth = 1280;
    await start({ ticketWidth: 780 });
    await run(true);
    expect(line()).toBe(usual);
    words = "ten jars";
    await run(false);
    expect(line()).toBe("New version, just now");
    await run(true);
    expect(line()).toBe(usual);
    await stop();

    // A task's file, and the page of someone it was shared with: as before.
    window.innerWidth = 390;
    for (const over of [{ of: "t_9", id: "t_9" }, { look: "Rosa", id: "sample" }]) {
      await start(over);
      await run(true, over.id);
      expect(line()).toBe(usual);
      words += "!";
      await run(false, over.id);
      expect(line()).toBe(usual);
      await stop();
    }
  } finally {
    window.innerWidth = width;
    served.clear();
    await stop();
  }
});

test("someone a ticket was shared with asks for the file once", async () => {
  const { LookOnly } = await import("../../lib/lookOnly");
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let view!: (path: string) => void;
  function Trigger() {
    view = useContext(FileLinkContext)!.open;
    return null;
  }
  let reads = 0;
  served.set("notes.txt", async () => { reads++; return { path: "notes.txt", root: "project", dir: "/p", size: 1, tooLarge: false, content: "a" }; });
  try {
    await act(async () => root.render(createElement(LookOnly.Provider, { value: "Rosa" }, createElement(FileLinksProvider, { slug: "demo", ticketId: "sample", panel: { current: null }, children: createElement(Trigger) }))));
    await act(async () => view("notes.txt"));
    await act(async () => { actual.showTicket("demo", { id: "sample", running: true } as never); actual.showTicket("demo", { id: "sample", running: false } as never); });
    await act(async () => view("notes.txt"));
    expect(reads).toBe(1);
  } finally {
    served.clear();
    act(() => root.unmount());
  }
});
