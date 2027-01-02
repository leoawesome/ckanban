// The files under a reply in a browser-like page: order, thumbnails, the fold's words, and a picture that won't load.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChatFiles } = await import("./ChatParts");

let unmount = () => {};
afterEach(() => { unmount(); document.body.innerHTML = ""; });
const opened: string[] = [];
const more: string[] = [];
function render(names: (string | { name: string; size: number })[], canCopy = true, onDownload = (_name: string) => {}) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const draw = (list: typeof names) => act(() => root.render(createElement(ChatFiles, {
    files: list.map((n) => ({ updatedAt: "2026-01-01T00:00:00Z", ...(typeof n === "string" ? { name: n, size: 10 } : n) })), canCopy, pictureUrl: (f: { name: string }) => `/o/${f.name}`,
    onOpen: (n: string) => void opened.push(n), onMore: (n: string) => void more.push(n), onCopy() {}, onDownload,
  })));
  draw(names);
  unmount = () => act(() => root.unmount());
  return draw;
}
const rows = () => [...document.querySelectorAll(".chat-file b")].map((b) => b.textContent);
const thumbs = () => [...document.querySelectorAll<HTMLButtonElement>(".qthumb")];
const head = () => document.querySelector<HTMLButtonElement>(".chat-files-head");
const click = (el: Element) => act(() => (el as HTMLElement).click());

test("a finished PDF and its page: two rows that differ, the PDF first, each with its own icon and its ending", () => {
  render(["2026-12-22-quotation-tatami.html", "2026-12-22-quotation-tatami.pdf"]);
  expect(rows()).toEqual(["2026-12-22-quotation-tatami.pdf", "2026-12-22-quotation-tatami.html"]);
  const [pdf, page] = document.querySelectorAll(".chat-file > svg");
  expect(pdf.innerHTML).not.toBe(page.innerHTML);
  expect(document.querySelector(".chat-file .cut-tail")?.textContent).toBe("atami.pdf");
  expect(head()).toBeNull();
});

test("the fold names what is inside; results come first, then other files, then one row of pictures", () => {
  render(["a.png", "build.log", "z.pdf", "page.html", "b.png"]);
  expect(head()?.textContent).toContain("1 PDF, 1 page, 2 pictures, 1 other file");
  expect(rows()).toEqual([]);
  expect(thumbs()).toHaveLength(0);
  click(head()!);
  expect(rows()).toEqual(["z.pdf", "page.html", "build.log"]);
  expect(thumbs()).toHaveLength(2);
  expect(document.querySelector(".chat-files")!.lastElementChild!.className).toContain("qphotos");
});

test("pictures are one entry: many of them with two files stay folded, alone they show at once", () => {
  render(["1.png", "2.png", "3.png", "4.png", "5.png", "6.png"]);
  expect(head()).toBeNull();
  // Only the first few load, and only when near the screen.
  expect(thumbs()).toHaveLength(4);
  expect(thumbs()[3].textContent).toBe("+3");
  expect(thumbs()[0].querySelector("img")?.getAttribute("loading")).toBe("lazy");
  expect(thumbs()[0].getAttribute("aria-label")).toContain("1.png");
  click(thumbs()[3]);
  expect(document.querySelector("[role=dialog] h3")?.textContent).toBe("4.png");
  expect(document.querySelector("[role=dialog] img")?.getAttribute("src")).toBe("/o/4.png");
});

test("a picture that won't load becomes a file row, and the next one takes its place", () => {
  render(["1.png", "2.png"]);
  act(() => { thumbs()[0].querySelector("img")!.dispatchEvent(new Event("error")); });
  expect(rows()).toEqual(["1.png"]);
  expect(thumbs()).toHaveLength(1);
  click(document.querySelector(".chat-file .view")!);
  expect(opened.at(-1)).toBe("1.png");
});

test("a very large picture is a row, so opening the chat never loads it", () => {
  render([{ name: "scan.png", size: 30 * 1024 * 1024 }, "small.png"]);
  expect(rows()).toEqual(["scan.png"]);
  expect(thumbs()).toHaveLength(1);
});

test("files that move to a newer reply never leave the rest hidden without a fold to open", () => {
  const draw = render(["a.md", "b.md", "c.md"]);
  expect(rows()).toEqual([]);
  draw(["a.md"]);
  expect(rows()).toEqual(["a.md"]);
});

test("Open shows that file; the line about more files goes to the rest in Outputs", () => {
  const names = Array.from({ length: 20 }, (_, i) => `doc-${String(i).padStart(2, "0")}.md`);
  render(names);
  click(head()!);
  const at = opened.length;
  click(document.querySelector(".chat-more-files")!);
  expect(opened).toHaveLength(at);
  expect(names).toContain(more.at(-1)!);
  expect(rows()).not.toContain(more.at(-1)!);
});

test("a phone without file copy downloads directly, including shared chats", () => {
  window.happyDOM.setWindowSize({ width: 390, height: 844 });
  const downloads: string[] = [];
  render(["docs/price.pdf"], false, (name) => downloads.push(name));
  const button = document.querySelector<HTMLButtonElement>(".chat-file-more")!;
  expect(button.getAttribute("aria-label")).toBe("Download price.pdf");
  expect(button.title).toBe("Download");
  click(button);
  expect(downloads).toEqual(["docs/price.pdf"]);
});
