import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { OutputFile, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

const lists: PromiseWithResolvers<OutputFile[]>[] = [];
const reads: PromiseWithResolvers<string>[] = [];
let refresh: () => void;
let resize: (width: number) => void;
globalThis.ResizeObserver = class {
  constructor(fn: Function) { resize = width => fn([{ contentRect: { width } }]); }
  observe() {}
  unobserve() {}
  disconnect() {}
};
function request<T>(queue: PromiseWithResolvers<T>[]) {
  const next = Promise.withResolvers<T>();
  queue.push(next);
  return next.promise;
}
const actual = await import("../../lib/api/index");
mock.module("../../lib/api", () => ({
  ...actual,
  api: { ...actual.api, outputs: () => request(lists), outputText: () => request(reads), webPages: () => new Promise(() => {}) },
  subscribe(fn: Function) {
    refresh = () => fn({ type: "session.updated", profile: "red", id: "one" });
    return () => {};
  },
}));
const { act, createElement, Profiler } = await import("react");
const { createRoot } = await import("react-dom/client");
mock.module("./PdfView", () => ({ PdfView: () => null }));
const { Outputs } = await import("./Outputs");
let root: ReturnType<typeof createRoot>;
let count = 0;
const body = () => document.querySelector(".output-body")?.textContent;
const commits: string[] = [];
function render(slug = "red", id = "one", focus?: string) {
  return act(async () => {
    root.render(createElement(Profiler, { id, onRender: () => { commits.push(body() ?? ""); } },
      createElement(Outputs, { slug, ticket: { id } as Ticket, focus, onCount: n => { count = n; } })));
  });
}
const files = ["amber.txt", "blue.txt"].map(name => ({ name, size: 6, updatedAt: "2026-01-01T00:00:00Z" }));
const click = (selector: string) => act(async () => { document.querySelector<HTMLButtonElement>(selector)!.click(); });
const pick = (name: string) => click('.output-file[title^="' + name + '"]');
function settle<T>(r: PromiseWithResolvers<T>, value: T | Error) {
  return act(async () => { if (value instanceof Error) r.reject(value); else r.resolve(value); });
}
beforeEach(() => { root = createRoot(document.body.appendChild(document.createElement("div"))); });
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  lists.length = reads.length = commits.length = count = 0;
});

for (const late of ["old", new Error("old")]) {
  test("Blue survives late Amber " + late, async () => {
    await render();
    await settle(lists[0], files);
    await pick("blue");
    await settle(reads[1], "Blue");
    await settle(reads[0], late);
    expect(body()).toBe("Blue");
  });
}

test("no commit flashes old text under another name", async () => {
  await render();
  await settle(lists[0], files);
  await settle(reads[0], "Amber");
  commits.length = 0;
  await pick("blue");
  expect(commits[0]).toBe("Loading…");
});

test("Amber to Blue to Amber keeps the newest error", async () => {
  await render();
  await settle(lists[0], files);
  await pick("blue");
  await pick("amber");
  await settle(reads[2], new Error("offline"));
  await settle(reads[0], "old");
  expect(body()).toBe("Could not load: offline");
});

test("only newest refresh changes files and count", async () => {
  await render();
  refresh();
  refresh();
  await settle(lists[2], []);
  await settle(lists[1], files);
  await settle(lists[0], new Error("late"));
  expect(count).toBe(0);
  expect(document.body.textContent).toContain("No output files yet");
});

test("old list failure cannot replace empty results", async () => {
  await render();
  refresh();
  await settle(lists[1], []);
  await settle(lists[0], new Error("late"));
  expect(document.body.textContent).toContain("No output files yet");
});

test("refresh ignores text from a prior revision", async () => {
  await render();
  await settle(lists[0], files);
  refresh();
  await settle(lists[1], [{ ...files[0], updatedAt: "2026-01-02T00:00:00Z" }]);
  await settle(reads[1], "new");
  await settle(reads[0], "old");
  expect(body()).toBe("new");
});

for (const [slug, id] of [["green", "one"], ["red", "two"]]) {
  test("same filename after switching to " + slug + id, async () => {
    await render();
    await settle(lists[0], files);
    refresh();
    await render(slug, id);
    expect(count).toBe(0);
    await settle(lists[2], files);
    await settle(reads.at(-1)!, "new");
    await settle(reads[0], "old");
    await settle(lists[1], []);
    expect(count).toBe(2);
    expect(body()).toBe("new");
  });
}

test("reopening after dismissal starts a fresh read", async () => {
  await render();
  await settle(lists[0], files);
  await act(async () => resize(390));
  await pick("amber");
  const pending = reads.at(-1)!;
  await click(".output-back");
  await settle(pending, "old");
  expect(body()).toBeUndefined();
  await pick("amber");
  expect(body()).toBe("Loading…");
  await settle(reads.at(-1)!, "new");
  expect(body()).toBe("new");
});

test("missing named file after list retry never falls back to Amber", async () => {
  await render("red", "one", "lost.txt");
  await settle(lists[0], new Error("offline"));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("offline");
  await click(".load-error button");
  await settle(lists[1], files);
  expect(body()).toContain("lost.txt");
  expect(reads).toHaveLength(0);
});

test("a mockup opened from a questions form: the bar flips, picks into the saved form and goes back to the chat", async () => {
  const from = { key: "form", step: 0, questions: [{ question: "Which?", options: [{ label: "a", mockup: "a.html" }, { label: "b", mockup: "b.html" }] }] };
  const back = mock(() => {});
  await act(async () => {
    root.render(createElement(Outputs, { slug: "red", ticket: { id: "one" } as Ticket, focus: "mockups/a.html", onCount: () => {}, from, onBackToChat: back }));
  });
  await settle(lists[0], ["a", "b"].map((n) => ({ name: `mockups/${n}.html`, size: 6, updatedAt: "2026-01-01T00:00:00Z" })));
  const bar = () => document.querySelector(".output-pickbar")!.textContent;
  expect(bar()).toBe("1 of 2 Picked");
  await click("[aria-label='Next design']");
  expect(bar()).toBe("2 of 2Use this design");
  await click(".output-use");
  expect(back).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem("form")).toContain('"picked":["b"]');
  localStorage.clear();
});

const shot = (n: number) => ({ name: `kanban-2026-12-14T13-04-09-${n}Z.png`, size: 6, updatedAt: "2026-01-02T00:00:00Z" });
const group = () => [...document.querySelectorAll<HTMLButtonElement>(".tree-row[aria-expanded]")].find((b) => b.textContent!.includes("Pictures taken while working"));
const listed = () => [...document.querySelectorAll(".output-file .output-name")].map((n) => n.textContent);

test("automatic pictures sit in one closed group at the end; the group opens, and search looks inside", async () => {
  await render();
  await settle(lists[0], [shot(526), shot(397), ...files, { ...files[0], name: "kanban-photo.png" }, ...Array.from({ length: 8 }, (_, i) => ({ ...files[0], name: `x${i}.txt` }))]);
  expect(group()?.textContent).toBe("Pictures taken while working2");
  expect(group()?.getAttribute("aria-expanded")).toBe("false");
  expect(listed()).toContain("kanban-photo.png");
  expect(listed().some((n) => n!.includes("T13"))).toBe(false);
  const rows = [...document.querySelectorAll(".tree-row")];
  expect(rows.at(-1)).toBe(group());
  // Never the file shown first by itself.
  expect(document.querySelector(".output-bar-name")?.textContent).toBe("amber.txt");
  await click(".tree-row[aria-expanded]");
  expect(listed().at(-1)).toBe("kanban-2026-12-14T13-04-09-526Z.png");
  await click(".tree-row[aria-expanded]");
  expect(listed()).toHaveLength(11);
  const input = document.querySelector<HTMLInputElement>(".file-filter input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "09-397");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(listed()).toEqual(["kanban-2026-12-14T13-04-09-397Z.png"]);
});

test("an automatic picture asked for by name opens its group", async () => {
  await render("red", "one", shot(526).name);
  await settle(lists[0], [...files, shot(397), shot(526)]);
  expect(group()?.getAttribute("aria-expanded")).toBe("true");
  expect(document.querySelector(".output-file.selected")?.textContent).toContain("526Z.png");
});

const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}T00:00:00Z`;
/** Files by name, the first one newest. */
const made = (...names: string[]) => names.map((name, i) => ({ name, size: 6, updatedAt: day(28 - i) }));
const logs = (n: number) => made(...Array.from({ length: n }, (_, i) => `logs/run-${i}.log`));
const featured = () => [...document.querySelectorAll(".output-featured .output-file")].map((b) => b.getAttribute("title")!.split("\n")[0]);
const marked = () => [...document.querySelectorAll('.output-file[aria-selected="true"]')].map((b) => b.getAttribute("title")!.split("\n")[0]);
const folders = () => [...document.querySelectorAll(".tree-row[aria-expanded]")].map((b) => `${b.querySelector(".tree-dir")!.textContent} ${b.getAttribute("aria-expanded")}`);
const first = () => document.querySelector(".output-bar-name")?.textContent;

test("the group holds results only: reports, then the newest others, pictures last; working files stay in the list below", async () => {
  await render();
  await settle(lists[0], [...made("logs/tests.log", "logs/summary.md", "shots/new.png", "logs/shot.png", "notes.md", "status.md", "status.json", "data.json", "list.csv", "pages/offer.html"), ...logs(3), { ...files[0], name: "report.md" }]);
  expect(featured()).toEqual(["report.md", "list.csv", "pages/offer.html", "shots/new.png"]);
  expect(first()).toBe("report.md");
  for (const name of ["notes.md", "status.md", "status.json", "data.json"]) expect(listed()).toContain(name);
  expect(folders()).toEqual(["logs false", "pages false", "shots false"]);
});

test("the group stops at six, and a picture gives way to a document", async () => {
  await render();
  await settle(lists[0], [...made("a.png", "b/1.pdf", "b/2.pdf", "b/3.pdf", "b/4.pdf", "b/5.pdf", "b/6.pdf"), ...logs(6)]);
  expect(featured()).toEqual([1, 2, 3, 4, 5, 6].map((n) => `b/${n}.pdf`));
});

test("only working files: no group, and a long list still starts with its folders shut", async () => {
  await render();
  await settle(lists[0], [...made("data.json", "notes.md"), ...logs(12), ...made("tmp/x.json")]);
  expect(featured()).toEqual([]);
  expect(document.body.textContent).not.toContain("Reports and recent");
  expect(folders()).toEqual(["logs false", "tmp false"]);
  // No result to show first: the pick of before.
  expect(first()).toBe("notes.md");
});

for (const [what, names, want] of [
  ["a lone status.md is a result", ["data.json", "notes.md", "status.md"], "status.md"],
  ["status.md beside status.json isn't", ["status.md", "status.json", "photo.png"], "photo.png"],
  ["a result in a folder comes before notes", ["notes.md", "out/price.pdf"], "price.pdf"],
  ["a report comes before a newer page", ["page.html", "report.md"], "report.md"],
  ["only the AI's notes", ["data.json", "notes.md"], "notes.md"],
  ["one file", ["data.json"], "data.json"],
] as const) {
  test(`shown first in a short list: ${what}`, async () => {
    await render();
    await settle(lists[0], made(...names));
    expect(first()).toBe(want);
    expect(marked()).toEqual([names.find((n) => n.endsWith(want))!]);
  });
}

test("a file asked for by name wins over the results", async () => {
  await render("red", "one", "logs/run-1.log");
  await settle(lists[0], [...made("report.md"), ...logs(12)]);
  expect(first()).toBe("run-1.log");
  expect(marked()).toEqual(["logs/run-1.log"]);
});

test("where the list fills the tab no row looks open, and no folder is held open, until a file was opened", async () => {
  await render();
  await settle(lists[0], [...made("out/report.md", "out/b.pdf"), ...logs(12)]);
  await act(async () => resize(390));
  expect(marked()).toEqual([]);
  expect(document.querySelector(".output-row.selected")).toBeNull();
  expect(folders()).toEqual(["logs false", "out false"]);
  await click('.output-featured .output-file[title^="out/b.pdf"]');
  await click(".output-back");
  expect(new Set(marked())).toEqual(new Set(["out/b.pdf"]));
  // Wide again: the row and its preview side by side.
  await act(async () => resize(900));
  expect(first()).toBe("b.pdf");
});

test("the row of an HTML file says how many comments wait, until they are gone", async () => {
  const { changeComments } = await import("./commentStore");
  const { mockKey } = await import("./mockParts");
  const c = { id: "m_a", kind: "button", words: "Pay", near: "", selector: "#pay", key: "button|Pay|", note: "Green" };
  const key = mockKey("red", "one", "outputs/sub/b.html");
  await act(async () => changeComments(key, () => [c, { ...c, id: "m_b" }]));
  await render();
  await settle(lists[0], ["a.html", "sub/b.html", "amber.txt"].map((name) => ({ name, size: 6, updatedAt: "2026-01-01T00:00:00Z" })));
  const row = (name: string) => document.querySelector(`.output-file[title^="${name}"]`)!.textContent!;
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('.tree-row[aria-expanded="false"]')].forEach((b) => b.click()); });
  expect(row("sub/b.html")).toContain("2 comments not sent");
  expect(row("a.html") + row("amber.txt")).not.toContain("not sent");
  await act(async () => changeComments(key, (all) => all.slice(1)));
  expect(row("sub/b.html")).toContain("1 comment not sent");
  await act(async () => changeComments(key, () => []));
  expect(row("sub/b.html")).not.toContain("not sent");
});

test("while commenting is on, the switch is the one filled button in the bar; Share is a plain one", async () => {
  await render();
  await settle(lists[0], [{ name: "a.html", size: 6, updatedAt: "2026-01-01T00:00:00Z" }]);
  await settle(reads[0], "<p>Hi</p>");
  const filled = () => [...document.querySelectorAll(".output-bar .btn.primary")].map((b) => b.textContent!.trim());
  expect(filled()).toEqual(["Share"]);
  await click(".mc-switch");
  expect(filled()).toEqual(["Commenting"]);
  await click(".mc-switch");
  expect(filled()).toEqual(["Share"]);
});

const page = (name: string) => ({ name, size: 6, updatedAt: "2026-01-01T00:00:00Z" });
/** Picks a part of the page and types a comment on it. */
async function write(text: string) {
  const { CK } = await import("./mockParts");
  await act(async () => {
    const e = new Event("message");
    Object.assign(e, { data: { ck: CK, type: "pick", rect: { x: 0, y: 0, w: 9, h: 9 }, part: { kind: "button", words: "Pay", near: "", selector: "#pay", key: "button|Pay|" } } });
    Object.defineProperty(e, "source", { value: document.querySelector("iframe")!.contentWindow });
    window.dispatchEvent(e);
  });
  await act(async () => {
    const el = document.querySelector<HTMLTextAreaElement>(".mc-note")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const asks = () => document.querySelector("[role=alertdialog] h3")?.textContent ?? null;
const answer = (label: string) => act(async () => { [...document.querySelectorAll<HTMLButtonElement>("[role=alertdialog] button")].find((b) => b.textContent!.startsWith(label))!.click(); });
const name = () => document.querySelector(".output-bar-name")?.textContent ?? null;
const note = () => document.querySelector<HTMLTextAreaElement>(".mc-note")?.value ?? null;

test("a half-written comment: another file, Files and Next ask first; the open file's own row doesn't", async () => {
  await render();
  await settle(lists[0], [page("a.html"), page("b.html")]);
  await settle(reads[0], "<p>A</p>");
  const tab = resize; // the editor watches its own size too
  await write("Green");
  await pick("a.html");
  expect([asks(), note()]).toEqual([null, "Green"]);
  await pick("b.html");
  expect([asks(), name(), note()]).toEqual(["Discard draft?", "a.html", "Green"]);
  await answer("Cancel");
  expect([asks(), name(), note()]).toEqual([null, "a.html", "Green"]);
  await pick("b.html");
  await answer("Discard");
  expect([asks(), name(), note()]).toEqual([null, "b.html", null]);
  await settle(reads.at(-1)!, "<p>B</p>");
  // Where the file fills the tab.
  await act(async () => tab(390));
  await write("Red");
  for (const button of [".output-back", ".output-pager .link-btn:last-child"]) {
    await click(button);
    expect([asks(), name(), note()]).toEqual(["Discard draft?", "b.html", "Red"]);
    await answer("Cancel");
  }
  await click(".output-back");
  await answer("Discard");
  expect([asks(), document.querySelector(".output-view")]).toEqual([null, null]);
  // Opened again: no left-over editor.
  await pick("b.html");
  await settle(reads.at(-1)!, "<p>B</p>");
  expect(note()).toBeNull();
});

test("a mockup that can't load says so with Retry; its error isn't handed on as the page", async () => {
  await render();
  await settle(lists[0], [page("a.html")]);
  await settle(reads[0], "<p>A</p>");
  await click(".mc-switch");
  refresh();
  await settle(lists[1], [{ ...page("a.html"), updatedAt: "2026-01-02T00:00:00Z" }]);
  await settle(reads[1], new Error("offline"));
  const alert = () => document.querySelector(".output-body [role=alert]")?.textContent ?? null;
  const off = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.disabled;
  expect(alert()).toContain("Couldn't load this: offline");
  expect(document.querySelector("iframe")).toBeNull();
  expect([name(), off(".mc-switch"), off(".output-bar .link-btn"), document.querySelector(".mc-switch")!.textContent]).toEqual(["a.html", true, true, "Comment"]);
  await click(".share-btn");
  // Copy source reads the file again, since nothing of it is here.
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>(".share-menu [role=menuitem]")].find((b) => b.textContent!.startsWith("Copy source"))!.click(); });
  expect(reads).toHaveLength(3);
  await click(".output-body .load-banner button");
  expect(alert()).toBeNull();
  await settle(reads[3], "<p>A2</p>");
  expect(document.querySelector("iframe")!.getAttribute("srcdoc")).toContain("A2");
  expect([off(".mc-switch"), off(".output-bar .link-btn")]).toEqual([false, false]);
});

test("a file without a preview offers Download, never its raw signs", async () => {
  await render();
  await settle(lists[0], [{ name: "clips/oven tour.mp4", size: 2048, updatedAt: "2026-01-01T00:00:00Z" }]);
  if (!document.querySelector(".output-binary")) await pick("clips/oven tour");
  const link = document.querySelector<HTMLAnchorElement>(".output-binary a")!;
  expect([link.textContent, link.getAttribute("href"), link.getAttribute("download"), link.target])
    .toEqual(["Download", "/api/profiles/red/tickets/one/outputs/clips/oven%20tour.mp4?download=1", "oven tour.mp4", ""]);
});

test("the same for a text file that turns out to hold no text", async () => {
  await render();
  await settle(lists[0], files);
  await settle(reads[0], "a\0b");
  expect(document.querySelector(".output-binary a")?.textContent).toBe("Download");
});

test("an incoming link replaces the mounted reader and can reopen the same missing file", async () => {
  const followOutput = { current: null as null | ((file: string | null, go: () => void) => void) };
  await act(async () => root.render(<Outputs slug="red" ticket={{ id: "one" } as Ticket} focus="amber.txt" followOutput={followOutput} />));
  await settle(lists[0], files);
  await act(async () => resize(390));
  const follow = (name: string) => act(async () => followOutput.current!(name, () => {}));
  await follow("blue.txt");
  await settle(reads.at(-1)!, "Blue");
  expect(body()).toContain("Blue");
  await follow("lost.txt");
  expect(document.querySelector(".output-missing-name")?.textContent).toBe("lost.txt");
  await click(".output-back");
  await follow("lost.txt");
  expect(document.querySelector(".output-missing-name")?.textContent).toBe("lost.txt");
});

test("blank text is empty only after loading", async () => {
  await render();
  await settle(lists[0], made("blank.html"));
  expect(body()).toBe("Loading…");
  await settle(reads[0], "  \r\n");
  expect(body()).toContain("This file is empty");
  expect(document.querySelector(".output-view.html, iframe, [aria-label='Open in new tab']")).toBeNull();
});

for (const name of ["box.png", "map.pdf", "archive.zip"]) {
  test("zero bytes before previewing " + name, async () => {
    await render();
    await settle(lists[0], [{ ...files[0], name, size: 0 }]);
    expect(body()).toContain("This file is empty");
  });
}

test("every word anywhere in the path, in any order", async () => {
  await render();
  await settle(lists[0], [...made("spring/cover_green.html", "fall/green.html", "spring/red.html"), ...logs(12)]);
  const input = document.querySelector<HTMLInputElement>(".file-filter input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "GREEN  pri");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(listed()).toEqual(["cover_green.html"]);
  expect(document.querySelector(".output-file")?.getAttribute("title")).toStartWith("spring/cover_green.html");
});

test("Previous and Next follow Reports and recent until the file drops out", async () => {
  await render();
  const docs = made("z.csv", "a.csv", "report.md");
  await settle(lists[0], [...docs, ...logs(12)]);
  await act(async () => resize(390));
  await pick("report");
  const count = () => document.querySelector(".output-pager span")?.textContent;
  expect(count()).toBe("1 of 3");
  await click(".output-pager button:last-child");
  expect(first()).toBe("z.csv");
  expect(count()).toBe("2 of 3");
  await click(".output-pager button");
  expect(first()).toBe("report.md");
  refresh();
  await settle(lists[1], docs);
  expect(count()).toBe("2 of 3");
});

test("table cells stay text, binary and failed reads never become tables or empty messages", async () => {
  await render();
  await settle(lists[0], made("sales.csv"));
  await settle(reads[0], 'Item,Qty\n"<b>tea</b>",4');
  expect(document.querySelector('[aria-label="Table sales.csv"] th[scope=row]')?.textContent).toBe("<b>tea</b>");
  expect(document.querySelector("table b")).toBeNull();
  expect(document.querySelector("td.n")?.textContent).toBe("4");
  refresh();
  await settle(lists[1], made("data.tsv"));
  await settle(reads[1], "a\tb\n\0");
  expect(body()).toContain("No preview");
  refresh();
  await settle(lists[2], [{ ...files[0], name: "a.csv", size: 0 }]);
  await settle(reads[2], new Error("gone, retry"));
  expect(body()).toBe("Could not load: gone, retry");
});

test("the table says what was left out and links to the full file", async () => {
  await render();
  await settle(lists[0], made("prices.csv"));
  await settle(reads[0], "a,".repeat(119) + "b\n" + "x,4\n".repeat(201));
  expect(document.querySelector(".csv-more")?.textContent).toBe("1 more row is not shown. Download the file to see all 201. Only the first 50 of 120 columns are shown.");
  expect(document.querySelector(".csv-more a")?.getAttribute("download")).toBe("prices.csv");
});

test("a chat link and picking the same report under All files both use the full order", async () => {
  await render("red", "one", "report.md");
  await settle(lists[0], [...made("z.csv", "a.csv", "report.md"), ...logs(12)]);
  await act(async () => resize(390));
  const count = () => document.querySelector(".output-pager span")?.textContent;
  expect(count()).toBe("14 of 15");
  await click(".output-back");
  await pick("report");
  expect(count()).toBe("1 of 3");
  await click(".output-back");
  await click('.output-files > .output-row .output-file[title^="report"]');
  expect(count()).toBe("14 of 15");
});
