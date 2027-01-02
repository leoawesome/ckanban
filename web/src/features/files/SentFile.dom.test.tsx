// A page or a report given in a chat (happy-dom): a click on its card opens it in a window over the chat, a page only
// ever in a sealed frame, and every other file and click stays what it was.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const PAGE = "<h1>Opening hours</h1><script>parent.document.title='taken'</script>";
const REPORT = "# Oven check\n\n| Oven | Heat |\n| --- | --- |\n| Left | 230 |";
/** What the board answers for a file's text; `sizes` by its ending. */
let answer: (url: string) => Promise<Response> = async () => new Response("");
let sizes: Record<string, number> = {};
let read: string[] = [];
globalThis.fetch = (async (url: string) => {
  const u = String(url);
  if (!u.startsWith("/api/attachments/")) return Response.json({});
  if (u.endsWith("/info")) return Response.json({ size: sizes[/\.(\w+)\/info$/.exec(u)![1]] ?? 100 });
  read.push(u);
  return answer(u);
}) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Markdown } = await import("../chat/Transcript");
const { FRAME_CLOSE } = await import("./Outputs");
await import("./SentFile");

let letter = 0;
/** A stored name of its own each time: sizes are remembered per file. */
const at = (ext: string) => `/api/attachments/${(++letter).toString(16).padStart(32, "0")}.${ext}`;

let unmount = () => {};
const outside = mock((_: unknown) => {});
beforeEach(() => {
  window.happyDOM.setInnerWidth(1280);
  read = [];
  sizes = {};
  answer = async (u) => new Response(/\.md\?/.test(u) ? REPORT : PAGE, { headers: { "content-type": "text/plain" } });
  outside.mockClear();
});
afterEach(() => { unmount(); document.body.innerHTML = ""; });

async function card(name: string, ext = name.split(".").pop()!) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  // The chat around it, which has clicks and keys of its own.
  await act(async () => root.render(createElement("div", { onClick: outside, onKeyDown: outside }, createElement(Markdown, { text: `Here:\n\n[${name}](${at(ext)})` }))));
  unmount = () => act(() => root.unmount());
  return document.querySelector<HTMLAnchorElement>(".file-card .file-open")!;
}
/** Clicks; true when the browser would still follow the link itself. */
async function click(el: HTMLElement, more: MouseEventInit = {}) {
  const e = new MouseEvent("click", { bubbles: true, cancelable: true, ...more });
  // The link isn't followed here: only whether it would be counts.
  let follows = false;
  const last = (x: Event) => { follows = !x.defaultPrevented; x.preventDefault(); };
  window.addEventListener("click", last);
  await act(async () => { el.dispatchEvent(e); });
  await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  window.removeEventListener("click", last);
  return follows;
}
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const frame = () => dialog()?.querySelector("iframe") ?? null;
const says = (source: unknown, data: unknown = FRAME_CLOSE) => act(async () => {
  const e = new Event("message");
  Object.assign(e, { data });
  Object.defineProperty(e, "source", { value: source });
  window.dispatchEvent(e);
});

test("a page's card opens it in a window, no tab, and only then reads it", async () => {
  const link = await card("hours.html");
  expect(read).toEqual([]);
  expect(await click(link)).toBe(false);
  expect(read).toHaveLength(1);
  expect(dialog()!.querySelector("h3")!.textContent).toBe("hours.html");
  expect(frame()!.getAttribute("srcdoc")).toContain("<h1>Opening hours</h1>");
  expect(dialog()!.querySelector("[aria-label='Open in new tab']")).not.toBeNull();
  expect(dialog()!.querySelector("a[download]")!.getAttribute("href")).toContain("download=1");
  expect(outside).not.toHaveBeenCalled();
});

test("the page's frame may run scripts and nothing else, and never has an address", async () => {
  await click(await card("hours.html"));
  expect(frame()!.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame()!.hasAttribute("src")).toBe(false);
  expect(frame()!.hasAttribute("allow")).toBe(false);
});

test("a report shows formatted, its table as a table, without a frame or a tab button", async () => {
  expect(await click(await card("oven.md"))).toBe(false);
  expect([...dialog()!.querySelectorAll("table td")].map((c) => c.textContent)).toEqual(["Left", "230"]);
  expect(frame()).toBeNull();
  expect(dialog()!.querySelector("[aria-label='Open in new tab']")).toBeNull();
  expect(dialog()!.querySelector("a[download]")).not.toBeNull();
});

test("other files, and a click that asks for a tab, stay the link's", async () => {
  expect(await click(await card("menu.pdf"))).toBe(true);
  unmount();
  expect(await click(await card("prices.csv"))).toBe(true);
  unmount();
  const link = await card("hours.html");
  for (const k of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) expect(await click(link, k)).toBe(true);
  expect(await click(document.querySelector<HTMLElement>(".file-card .file-btn")!)).toBe(true); // Download
  expect(dialog()).toBeNull();
  expect(read).toEqual([]);
});

test("Esc closes it, also from inside the page, and the keyboard returns to the card", async () => {
  const link = await card("hours.html");
  await click(link);
  expect(document.activeElement).not.toBe(link);
  await act(async () => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(link);
  await click(link);
  await says(window);
  await says(frame()!.contentWindow, { type: FRAME_CLOSE });
  expect(dialog()).not.toBeNull();
  await says(frame()!.contentWindow);
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(link);
  expect(outside).not.toHaveBeenCalled();
});

test("a report over 2 MB opens as before; a page that big still opens here", async () => {
  sizes = { md: 2 * 1024 * 1024 + 1, html: 2 * 1024 * 1024 + 1 };
  expect(await click(await card("log.md"))).toBe(true);
  expect(dialog()).toBeNull();
  unmount();
  expect(await click(await card("big.html"))).toBe(false);
  expect(frame()).not.toBeNull();
});

test("while it loads and when it can't be read it says so, with Download", async () => {
  let give: (r: Response) => void = () => {};
  answer = () => new Promise((r) => { give = r; });
  await click(await card("hours.html"));
  const status = () => dialog()!.querySelector("[role=status]")!.textContent;
  expect(status()).toBe("Loading…");
  expect(dialog()!.querySelector<HTMLButtonElement>("[aria-label='Open in new tab']")!.disabled).toBe(true);
  await act(async () => give(Response.json({ error: "attachment not found" }, { status: 404 })));
  expect(status()).toBe("This file isn't there any more.");
  expect(frame()).toBeNull();
  unmount();
  answer = async () => { throw new TypeError("Failed to fetch"); };
  await click(await card("oven.md"));
  expect(status()).toBe("This file couldn't be read. Close it and try again. Download it");
  expect(dialog()!.querySelector("a[download]")).not.toBeNull();
});

test("a card written into the text itself opens nothing and asks the board for nothing", async () => {
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string) => { asked.push(String(url)); return new Response(PAGE); }) as unknown as typeof fetch;
  try {
    for (const cls of ["file-card", "file-card audio"]) {
      const root = createRoot(document.body.appendChild(document.createElement("div")));
      const text = `<span class="${cls}" data-stored="../profiles/bakery/tickets?x=.html" data-name="menu.html"><a class="file-open audio-play" href="#">menu.html</a></span>`;
      await act(async () => root.render(createElement(Markdown, { text })));
      unmount = () => act(() => root.unmount());
      await click(document.querySelector<HTMLElement>(".file-open")!);
      expect(dialog()).toBeNull();
      unmount();
    }
    expect(asked).toEqual([]);
  } finally { globalThis.fetch = real; }
});

test("the window reads only a stored file, whatever name it is given", async () => {
  const { default: SentFile } = await import("./SentFile");
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(SentFile, { stored: "../profiles/bakery/tickets?x=.html", name: "menu.html", onClose() {} })));
  unmount = () => act(() => root.unmount());
  expect(read).toEqual([]);
  expect(frame()).toBeNull();
  expect(dialog()!.querySelector("[role=status]")!.textContent).toContain("This file isn't there any more.");
});

test("a blank page has no frame or new tab action", async () => {
  answer = async () => new Response("  \n");
  await click(await card("draft.html"));
  expect(document.querySelector(".file-none")?.textContent).toContain("This file is empty");
  expect(document.querySelector("iframe, [aria-label='Open in new tab']")).toBeNull();
});
