// Edit on an open file: saving, a file that changed meanwhile, text that isn't saved, and its words into the chat.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { until } = await import("../../lib/pageWait");
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("./PdfView", () => ({ PdfView: () => null }));
/** The disk: the text and a version that counts. */
let disk: { text: string; version: number } | null;
let more: object;
let asked: string[];
let fails: Response | null;
globalThis.fetch = (async (path: string, init: RequestInit = {}) => {
  const u = new URL(path, location.href), how = init.method ?? "GET", body = init.body ? JSON.parse(String(init.body)) : {};
  asked.push(`${how} ${u.pathname}`);
  if (!u.pathname.startsWith("/api/mac-files/")) return Response.json({ error: "not found" }, { status: 404 });
  if (how === "POST") { asked.push(`${body.action} ${body.path}`); return Response.json({ ok: true }); }
  if (!disk) return Response.json({ error: "this file isn't there any more" }, { status: 404 });
  if (how === "PUT") {
    if (fails) return fails;
    if (body.version !== `v${disk.version}`) return Response.json({ error: "this file was changed meanwhile", changed: true, version: `v${disk.version}` }, { status: 409 });
    disk = { text: body.text, version: disk.version + 1 };
    return Response.json({ version: `v${disk.version}` });
  }
  if (u.searchParams.get("edit")) return Response.json({ text: disk.text, version: `v${disk.version}` });
  return Response.json({ path: "notes.md", dir: "/Users/sam/shop", root: "mac", size: disk.text.length, content: disk.text.replace("sk-secret", "***"), binary: false, tooLarge: false, editable: true, locked: false, runs: false, ...more });
}) as unknown as typeof fetch;

const { act, createElement, useContext, useRef, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { FileLinkContext } = await import("../../lib/fileLinkContext");
const { FileLinksProvider } = await import("./FileViewer");
const { useMessageBox } = await import("../chat/AskAbout");
type OpenFile = import("./FileViewer").OpenFile;

let root: ReturnType<typeof createRoot>;
let view!: (path: string) => void;
let draft = "";
const fileRef: { current: OpenFile | null } = { current: null };
function Talk() {
  view = useContext(FileLinkContext)!.open;
  const box = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  draft = text;
  useMessageBox({ box, setDraft: setText });
  return createElement("textarea", { id: "say", ref: box, value: text, onChange: () => {} });
}
const act0 = (go: () => void) => act(async () => { go(); await Bun.sleep(5); });
async function open(over = false) {
  window.happyDOM.setInnerWidth(over ? 390 : 1280);
  await act0(() => root.render(createElement(FileLinksProvider, { slug: "demo", ticketId: "t_1", ticketWidth: 600, back: "Chat", fileRef, panel: { current: null }, children: createElement(Talk) } as never)));
  await act0(() => view("~/shop/notes.md"));
  await until(() => document.querySelector(".file-viewer .output-body > :not(.muted)"));
}
beforeEach(() => { disk = { text: "# Prices\n\nLemon tart\n", version: 1 }; more = {}; asked = []; fails = null; root = createRoot(document.body.appendChild(document.createElement("div"))); });
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; });
afterAll(() => GlobalRegistrator.unregister());

const button = (label: string, within = ".file-viewer") => [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)].find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.trim().replace(/Esc$/, "") === label);
const press = (label: string, within?: string) => act0(() => button(label, within)!.click());
const area = () => document.querySelector<HTMLTextAreaElement>(".file-edit textarea");
const type = (text: string) => act0(() => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area()!, text);
  area()!.dispatchEvent(new Event("input", { bubbles: true }));
});
const asks = () => document.querySelector("[role=alertdialog] h3")?.textContent ?? null;
const file = () => document.querySelector(".file-viewer");
const esc = () => act0(() => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });

test("Edit shows the plain text as it is on the disk, Save writes it and shows it formatted", async () => {
  disk!.text = "# Prices\r\n\r\nkey sk-secret\r\n";
  await open();
  expect(file()!.querySelector(".output-body > .md")).not.toBeNull();
  expect(file()!.textContent).toContain("***");
  expect(file()!.querySelector(".output-bar small")!.textContent).toBe("~/shop · on your Mac");
  await press("Edit");
  expect(area()!.value).toBe("# Prices\n\nkey sk-secret\n");
  // Nothing changed: nothing to save, whatever the line endings are.
  expect(button("Save")!.disabled).toBe(true);
  await type("# Prices\n\nkey sk-secret\nPlum cake\n");
  await press("Save");
  expect(disk).toEqual({ text: "# Prices\n\nkey sk-secret\nPlum cake\n", version: 2 });
  expect(area()).toBeNull();
  expect(file()!.textContent).toContain("Plum cake");
  expect(file()!.textContent).not.toContain("New version");
});

test("a file changed meanwhile: nothing is overwritten until he picks his text or the newer one", async () => {
  await open();
  await press("Edit");
  await type("mine\n");
  disk = { text: "a teammate's\n", version: 5 };
  await press("Save");
  expect(disk.text).toBe("a teammate's\n");
  expect(document.querySelector(".file-newer")!.textContent).toContain("Nothing is overwritten yet");
  expect(area()!.value).toBe("mine\n");
  // It changed once more: asked again.
  disk = { text: "a teammate's second\n", version: 6 };
  await press("Save my text over it");
  expect(disk.text).toBe("a teammate's second\n");
  await press("Save my text over it");
  expect(disk.text).toBe("mine\n");
  expect(file()!.textContent).toContain("mine");
  await press("Edit");
  await type("mine again\n");
  disk = { text: "newest\n", version: 9 };
  await press("Save");
  await press("Drop mine, show the newer one");
  expect(area()).toBeNull();
  expect(file()!.textContent).toContain("newest");
  expect(disk.text).toBe("newest\n");
});

test("a save that fails keeps the text and says why", async () => {
  await open();
  await press("Edit");
  await type("mine\n");
  fails = Response.json({ error: "the disk is full" }, { status: 507 });
  await press("Save");
  expect(document.querySelector(".file-viewer [role=alert]")!.textContent).toBe("Couldn't save: the disk is full. Your text is still here.");
  expect(area()!.value).toBe("mine\n");
});

test("text that isn't saved: every way out asks first, and Cancel keeps it", async () => {
  await open();
  await press("Edit");
  // Nothing typed: Escape is Cancel at once.
  await esc();
  expect([area(), asks()]).toEqual([null, null]);
  await press("Edit");
  await type("mine\n");
  const ways = [() => press("Cancel"), esc, () => press("Close"), () => act0(() => view("~/shop/other.md")), () => act0(() => fileRef.current!.leave(() => fileRef.current!.close()))];
  for (const way of ways) {
    await way();
    expect(asks()).toBe("Discard changes?");
    await press("Cancel", "[role=alertdialog]");
    expect([asks(), area()?.value, file()?.getAttribute("aria-label")]).toEqual([null, "mine\n", "notes.md"]);
  }
  const leaving = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leaving);
  expect(leaving.defaultPrevented).toBe(true);
  await act0(() => view("~/shop/other.md"));
  await press("Discard", "[role=alertdialog]");
  expect([area(), file()?.getAttribute("aria-label")]).toEqual([null, "other.md"]);
  expect(disk!.version).toBe(1);
});

test("⋯ has what a link's menu has; a locked or unshowable file has no Edit, and one that is gone says so", async () => {
  await open();
  await press("More for notes.md");
  expect([...document.querySelectorAll(".file-viewer [role=menuitem]")].map((m) => m.textContent)).toEqual(["Copy path", "Open with default app", "Reveal in Finder"]);
  await press("Reveal in Finder");
  expect(asked).toContain("reveal /Users/sam/shop/notes.md");
  await press("Close");
  more = { locked: true, editable: false };
  await act0(() => view("~/shop/notes.md"));
  expect(button("Edit")).toBeUndefined();
  expect(document.querySelector(".file-viewer-where")!.textContent).toContain("Locked");
  await press("Close");
  more = { content: null, tooLarge: true, editable: false, size: 5_000_000, runs: true };
  await act0(() => view("~/shop/notes.md"));
  expect(file()!.textContent).toContain("too big to show here");
  expect([...document.querySelectorAll(".file-none button")].map((b) => b.textContent!.trim())).toEqual(["Reveal in Finder"]);
  await press("Close");
  disk = null;
  await act0(() => view("~/shop/notes.md"));
  expect(file()!.textContent).toContain("This file isn't there any more.");
  disk = { text: "back\n", version: 1 }; more = {};
  await press("Look again");
  expect(file()!.textContent).toContain("back");
});

for (const over of [false, true]) {
  test(`words picked in a file go to the message box with its name; ${over ? "over the chat it closes" : "beside the chat it stays"}`, async () => {
    await open(over);
    const p = document.querySelector(".file-viewer .md p")!.firstChild!;
    document.getSelection()!.setBaseAndExtent(p, 0, p, 5);
    document.dispatchEvent(new Event("selectionchange"));
    await act(async () => { await Bun.sleep(200); });
    await press("Add to Chat");
    await act(async () => { await Bun.sleep(30); });
    expect(draft).toBe("> From notes.md:\n> Lemon\n\n");
    expect(!!file()).toBe(!over);
    expect(document.activeElement!.id).toBe("say");
    // Not while the text is edited.
    if (over) return;
    document.getSelection()!.removeAllRanges();
    await press("Edit");
    expect(document.querySelector(".file-viewer .ask-anchor")).toBeNull();
  });
}

test("an empty file still opens for editing", async () => {
  disk!.text = "";
  await open();
  expect(file()!.textContent).toContain("This file is empty");
  await press("Edit");
  expect(area()!.value).toBe("");
});

test("the chat reader shows TSV as a table and Edit gets its source", async () => {
  await open();
  disk!.text = "Item\tPrice\nCake\t4";
  await act0(() => view("~/shop/list.tsv"));
  expect(file()!.querySelector("td")?.textContent).toBe("4");
  await press("Edit");
  expect(area()!.value).toBe(disk!.text);
});

test("Add to Chat quotes the source of selected CSV cells", async () => {
  await open();
  disk!.text = 'Item;Price\n"Cake, large";40';
  await act0(() => view("~/shop/list.csv"));
  const start = file()!.querySelector("tbody th div")!.firstChild!;
  const end = file()!.querySelector("td div")!.firstChild!;
  document.getSelection()!.setBaseAndExtent(start, 0, end, 2);
  document.dispatchEvent(new Event("selectionchange"));
  await act(async () => { await Bun.sleep(200); });
  expect(button("Add to Chat")).toBeDefined();
  await press("Add to Chat");
  expect(draft).toBe('> From list.csv:\n> "Cake, large";40\n\n');
});
