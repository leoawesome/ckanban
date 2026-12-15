// The Looks list's Delete (happy-dom): only your own looks have it (never Board or a built-in look, nor one Claude is
// working on), it asks first, the look leaves the list, the look in use here goes back to Board and its allowed mark
// is forgotten, and the toast's Undo puts the kept copy back.
// React and the components load after the page exists (react-dom reads `window` when it loads), so they are imported
// below, not at the top.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response("{}", { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

// builtin.ts uses Vite's import.meta.glob, which Bun doesn't have.
mock.module("./builtin", () => ({
  BOARD_LOOK: { id: "board", name: "Board", description: "The plain columns" },
  BUILTIN_LOOKS: [{ id: "office", name: "Office", description: "", kit: 1, load: async () => "<p>office</p>" }],
}));
// The server's looks folder: ids in it, and what was deleted (kept in .old) or put back.
let folder: string[] = [];
const calls: string[] = [];
const entry = (id: string) => ({ id, name: id === "pixel" ? "Pixel-art office" : id, description: "", kit: 1, ok: true, problem: null });
mock.module("./looksApi", () => ({
  listLooks: async () => ({ folder: "/home/looks", guide: "/home/looks/GUIDE.md", looks: folder.map(entry), more: 0, boardKit: 1, whatsNew: [] }),
  readLook: async () => { throw new Error("not used"); },
  addLook: async () => { throw new Error("not used"); },
  deleteLook: async (id: string) => { calls.push(`delete ${id}`); folder = folder.filter((x) => x !== id); return { id, kept: `.old/${id}-1` }; },
  restoreLook: async (id: string) => { calls.push(`restore ${id}`); folder = [...folder, id].sort(); return { id }; },
}));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { LooksDialog } = await import("./LooksDialog");
const { Toaster } = await import("../../components/toast");
const choice = await import("./lookChoice");
const trust = await import("./lookTrust");

let unmount: (() => void) | null = null;
const H = "sha256:" + "a".repeat(64);
beforeEach(() => { localStorage.clear(); choice.rereadLookChoice(); calls.length = 0; folder = ["pixel", "night"]; });
afterEach(() => { unmount?.(); unmount = null; document.body.innerHTML = ""; localStorage.clear(); });

const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

async function open(opts: { tickets?: Record<string, unknown>[] } = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const Page = () => {
    const c = choice.useLookChoice();
    return createElement("div", null,
      createElement(LooksDialog, { current: c.use, onClose: () => {}, board: "kanban", boardName: "Kanban", tickets: (opts.tickets ?? []) as never }),
      createElement(Toaster));
  };
  await act(async () => { root.render(createElement(Page)); });
  await settle();
  unmount = () => act(() => root.unmount());
}
const buttons = (label: string) => [...document.querySelectorAll("button")].filter((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim().startsWith(label));
const click = async (b: Element | undefined) => { expect(b).toBeTruthy(); await act(async () => { (b as HTMLElement).click(); }); await settle(); };

test("only your own looks have Delete, and not while Claude is changing one", async () => {
  await open({ tickets: [{ id: "t1", title: "Change a look: night", status: "in_progress", tags: ["look"], body: "Change the look\nLook folder: `night`" }] });
  const del = buttons("Delete ").map((b) => b.getAttribute("aria-label"));
  expect(del).toContain("Delete Pixel-art office");
  expect(del).not.toContain("Delete Board");
  expect(del).not.toContain("Delete Office");
  expect(document.querySelectorAll(".look-row").length).toBe(4);
});

test("Delete asks first, Cancel keeps the look", async () => {
  await open();
  await click(buttons("Delete Pixel-art office")[0]);
  const box = document.querySelector("[role=alertdialog]");
  expect(box?.textContent).toContain("Delete Pixel-art office?");
  expect(box?.textContent).toContain("in your looks folder, in .old");
  await click([...box!.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Cancel")));
  expect(calls).toEqual([]);
  expect(document.querySelector("[role=alertdialog]")).toBeNull();
});

test("deleting the look in use shows Board again, forgets its allowed mark, and Undo puts it back", async () => {
  const k = choice.userKey("pixel");
  choice.pickLook(k, "Pixel-art office");
  trust.allowLook(k, H);
  expect(trust.allowedState(k, H)).toBe("yes");
  await open();
  await click(buttons("Delete Pixel-art office")[0]);
  const box = document.querySelector("[role=alertdialog]")!;
  expect(box.textContent).toContain("the board shows Board again");
  await click([...box.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Delete")));
  expect(calls).toEqual(["delete pixel"]);
  expect(choice.boardShowing()).toBe(true);
  expect(localStorage.getItem("ckanban.lookOther")).toBeNull();
  expect(trust.allowedState(k, H)).not.toBe("yes");
  expect(buttons("Delete Pixel-art office").length).toBe(0);
  expect(document.body.textContent).toContain("Deleted Pixel-art office");
  await click(buttons("Undo")[0]);
  expect(calls).toEqual(["delete pixel", "restore pixel"]);
  expect(buttons("Delete Pixel-art office").length).toBe(1);
  // Undo brings the look back to the list; this device stays on Board until it is picked again.
  expect(choice.boardShowing()).toBe(true);
});
