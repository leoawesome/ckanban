// A sent photo in rendered markdown (happy-dom): a click opens the photo viewer, and a photo wrapped in a link
// doesn't also follow the link. React and the components load after the page exists, so they are imported below.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response("{}", { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Markdown } = await import("./Transcript");
const { FileLinkContext } = await import("../../lib/fileLinkContext");

const a = `/api/attachments/${"a".repeat(32)}.png`;

let unmount: (() => void) | null = null;
afterEach(() => {
  unmount?.();
  unmount = null;
  document.body.innerHTML = "";
});

function render(text: string) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(createElement(Markdown, { text })));
  unmount = () => act(() => root.unmount());
  return host;
}

test("a photo inside a link opens the viewer and doesn't also follow the link", () => {
  const host = render(`[![image](${a})](https://example.com/page)`);
  const img = host.querySelector<HTMLImageElement>("img.attachment")!;
  expect(img.closest("a")).not.toBeNull();
  const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
  act(() => { img.dispatchEvent(ev); });
  expect(document.querySelector(".photo-modal")).not.toBeNull();
  expect(ev.defaultPrevented).toBe(true);
});

test("a block without a language or marked text is a message that wraps; code and drawings keep their lines", () => {
  // After a sentence: happy-dom drops the <pre> of a reply that starts with one (Chrome doesn't).
  const wraps = (md: string) => render("Here it is:\n\n" + md).querySelector(".code-block")!.classList.contains("wraps");
  expect(wraps("```\nHi Mei Ling, thanks!\n```")).toBe(true);
  expect(wraps("```text\n各位好，謝謝大家\n```")).toBe(true);
  expect(wraps("    Four spaces in\n")).toBe(true);
  expect(wraps("```ts\nconst a = 1;\n```")).toBe(false);
  expect(wraps("```\nsrc\n├── menu\n└── home.ts\n```")).toBe(false);
});

test("Copy text gives a message's exact characters", async () => {
  const text = "Hi Mei Ling,\n\n  two  spaces,\ta tab and 各位好 <b>&amp;</b>\n\nBest";
  let got = "";
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => { got = t; } } });
  const host = render("Here it is:\n\n```\n" + text + "\n```");
  await act(async () => host.querySelector<HTMLButtonElement>(".code-copy")!.click());
  expect(got).toBe(text);
});

/** Renders text inside a ticket where every path in `there` opens, and collects what a tap opens. */
async function renderFiles(text: string, there: string[], drafts = false) {
  const opened: string[] = [];
  const links = { open: (p: string) => void opened.push(p), find: async (ps: string[]) => new Set(ps.filter((p) => there.includes(p))) };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(FileLinkContext.Provider, { value: links }, createElement(Markdown, { text, drafts }))));
  unmount = () => act(() => root.unmount());
  const chips = [...host.querySelectorAll<HTMLElement>("a.path-chip")];
  /** What the eye sees: the text without the folder that stays in the page unseen (.path-dir). */
  const shown = (el: Element) => {
    const c = el.cloneNode(true) as Element;
    c.querySelectorAll(".path-dir").forEach((d) => d.remove());
    return c.textContent;
  };
  return { host, chips, opened, shown, names: chips.map(shown) };
}
const OUT = "/Users/me/.claude-kanban/tickets/t_1/outputs";

test("a file that opens shows its name; the tooltip and a tap keep the whole address", async () => {
  const { chips, names, opened } = await renderFiles(`The report is in \`${OUT}/report.md\`, notes in ~/work/notes.txt.`, [`${OUT}/report.md`, "~/work/notes.txt"]);
  expect(names).toEqual(["report.md", "notes.txt"]);
  expect(chips.map((c) => c.title)).toEqual([`Open ${OUT}/report.md`, "Open ~/work/notes.txt"]);
  act(() => chips.forEach((c) => c.click()));
  expect(opened).toEqual([`${OUT}/report.md`, "~/work/notes.txt"]);
});

test("short project paths, files that don't open and code blocks stay whole", async () => {
  const { host, names, shown } = await renderFiles(`See \`board/README.md\` and \`/gone/a.md\`.\n\n\`\`\`\n${OUT}/report.md\n\`\`\``, ["board/README.md", `${OUT}/report.md`]);
  expect(names).toEqual(["board/README.md"]);
  expect(shown(host)).toContain("/gone/a.md");
  expect(shown(host.querySelector("pre")!)).toContain(`${OUT}/report.md`);
});

test("a line number stays after the name", async () => {
  const { host, shown } = await renderFiles(`Look at ${OUT}/a.ts:42 first.`, [`${OUT}/a.ts`]);
  expect(shown(host)?.trim()).toBe("Look at a.ts:42 first.");
});

test("files with the same name show as many folders as tell them apart; the same file twice doesn't", async () => {
  const { names } = await renderFiles("`/a/one/report.md`, `/a/two/report.md` and `/a/plan.md`\n\nAgain `/a/plan.md`",
    ["/a/one/report.md", "/a/two/report.md", "/a/plan.md"]);
  expect(names).toEqual(["one/report.md", "two/report.md", "plan.md", "plan.md"]);
  unmount?.();
  const deeper = await renderFiles("`/a/one/out/report.md` `/a/two/out/report.md`", ["/a/one/out/report.md", "/a/two/out/report.md"]);
  expect(deeper.names).toEqual(["one/out/report.md", "two/out/report.md"]);
  unmount?.();
  const short = await renderFiles("`/a/board/README.md` `board/README.md`", ["/a/board/README.md", "board/README.md"]);
  expect(short.names).toEqual(["a/board/README.md", "board/README.md"]);
});

test("copying a draft, or selected words, still gives the whole address", async () => {
  let got = "";
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t: string) => { got = t; } } });
  const { host, names } = await renderFiles(`Here it is:\n\n> The report is in \`${OUT}/report.md\`.`, [`${OUT}/report.md`], true);
  expect(names).toEqual(["report.md"]);
  await act(async () => host.querySelector<HTMLButtonElement>(".draft-copy")!.click());
  expect(got).toBe(`The report is in ${OUT}/report.md.`);
  const sel = document.getSelection()!;
  sel.selectAllChildren(host.querySelector("blockquote")!);
  expect(sel.toString().trim()).toBe(`The report is in ${OUT}/report.md.`);
});

/** Copies a reply's Draft card with a stand-in clipboard. `rich: false`: a browser that takes no formatting. */
async function copyDraftOf(text: string, rich = true) {
  const got: { plain?: string; html?: string; plainOnly: boolean } = { plainOnly: true };
  class Item { constructor(readonly data: Record<string, Blob | Promise<Blob>>) {} }
  (globalThis as { ClipboardItem?: unknown }).ClipboardItem = rich ? Item : undefined;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async (t: string) => { got.plain = t; },
    write: async ([item]: Item[]) => {
      got.plainOnly = false;
      got.plain = await (await item.data["text/plain"]).text();
      got.html = await (await item.data["text/html"]).text();
    },
  } });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(createElement(Markdown, { text, drafts: true })));
  unmount = () => act(() => root.unmount());
  await act(async () => { host.querySelector<HTMLButtonElement>(".draft-copy")!.click(); });
  delete (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
  return { ...got, says: host.querySelector(".draft-copy")!.textContent };
}

const DRAFT = "Here it is:\n\n> Hi Sam,\n> we keep the date **fully** as agreed, see [ABC-1](https://example.com/abc-1?a=1&b=2).\n>\n> - the date\n> - the price\n>\n> Best";

test("Copy on a Draft card keeps bold, lists and links, with the plain text beside it", async () => {
  const got = await copyDraftOf(DRAFT);
  expect(got.plain).toBe("Hi Sam,\nwe keep the date fully as agreed, see ABC-1.\n\n- the date\n- the price\n\nBest");
  expect(got.html).toContain('<strong>fully</strong> as agreed, see <a href="https://example.com/abc-1?a=1&amp;b=2">ABC-1</a>.');
  expect(got.html).toContain("<li>the date</li><li>the price</li>");
  expect(got.html).not.toContain("Copy");
  expect(got.says).toBe("Copied ✓");
});

test("a Draft without formatting, or a browser that can't take it, copies the plain text as before", async () => {
  expect(await copyDraftOf("Here:\n\n> Hi, the desk is ready.\n> Can you come at 4?\n>\n> *Thanks!*"))
    .toEqual({ plain: "Hi, the desk is ready.\nCan you come at 4?\n\nThanks!", plainOnly: true, says: "Copied ✓" });
  expect((await copyDraftOf(DRAFT, false)).plain).toBe("Hi Sam,\nwe keep the date fully as agreed, see ABC-1.\n\n- the date\n- the price\n\nBest");
});

const boxes = (host: Element) => [...host.querySelectorAll(".tick-box")].map((b) => b.getAttribute("aria-label"));
test("tick boxes show in front of their line: tight, nested, loose, numbered, and before bold words", () => {
  const tight = render("- [x] Paint\n- [ ] Oil\n  - [x] Hinges\n- Plain");
  expect(boxes(tight)).toEqual(["done", "not done", "done"]);
  expect([...tight.querySelectorAll("li")].map((l) => l.classList.contains("task-item"))).toEqual([true, true, true, false]);
  unmount!();
  const loose = render("- [x] **Paint** the door\n\n- [ ] Oil\n\n- [x] `hinges`");
  expect(boxes(loose)).toEqual(["done", "not done", "done"]);
  expect([...loose.querySelectorAll("li")].every((l) => l.querySelector("p")!.firstElementChild!.classList.contains("tick-box"))).toBe(true);
  unmount!();
  expect(boxes(render("1. [x] Paint\n2. [ ] Oil"))).toEqual(["done", "not done"]);
});

test("instructions with tags as typed, and Copy formatted, keep the boxes too", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(createElement(Markdown, { text: "- [x] Paint <time>\n- [ ] Oil", tagsAsTyped: true })));
  unmount = () => act(() => root.unmount());
  expect(boxes(host)).toEqual(["done", "not done"]);
  expect(host.textContent).toContain("Paint <time>");
  const { formattedHtml } = await import("../../lib/share");
  const html = formattedHtml("list.md", "- [x] Paint\n- [ ] Oil");
  expect(html).toContain("\u2611");
  expect(html).toContain("\u2610");
  expect(html).not.toContain("<input");
});
