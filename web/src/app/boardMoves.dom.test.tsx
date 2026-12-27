// The user's own order of the boards in both lists: the dots, their choices, the keys and what stays open.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/bakery", width: 1280, height: 800 });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());
// As newer browsers do: the call answers with a promise.
let scrolledTo: string[] = [];
Element.prototype.scrollIntoView = function (this: Element) { scrolledTo.push(this.querySelector(".profile-name")?.textContent ?? ""); return Promise.resolve() as unknown as void; };

const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BoardPicker } = await import("./BoardPicker");
const { BoardSwitcher } = await import("./Shortcuts");
const { applyMove } = await import("../lib/boardOrder");
type Move = import("../lib/boardOrder").BoardMove;
type Profile = import("../lib/api").Profile;

const board = (slug: string, lessUsed = false) => ({ slug, name: slug[0].toUpperCase() + slug.slice(1), path: `/${slug}`, lessUsed }) as Profile;
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} }, fetch: () => new Promise(() => {}) });
let moves: Move[] = [];
let picked: string[] = [];
let closed = 0;
beforeEach(() => { moves = []; picked = []; closed = 0; scrolledTo = []; });

const $ = (css: string) => document.querySelector<HTMLElement>(css);
const dots = (name: string) => $(`[aria-label="Move ${name}"].board-grip`)!;
const choices = () => [...document.querySelectorAll(".board-moves button")].map((b) => b.textContent);
const click = (el: HTMLElement) => act(async () => el.click());
const key = (k: string, altKey = false) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, altKey, bubbles: true, cancelable: true })); });
const type = (text: string) => act(async () => {
  const input = $("input") as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const order = () => [...document.querySelectorAll<HTMLElement>("[data-board-row]")].map((r) => r.dataset.boardRow || "|").join(" ");

async function page(list: "menu" | "switch", run: () => Promise<void>, routines = false) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  function Host() {
    const [boards, setBoards] = useState([board("bakery"), board("garden"), board("studio"), board("attic", true)]);
    const onMove = (m: Move) => { moves.push(m); setBoards((b) => applyMove(b, m)); };
    const same = { current: "bakery", needYou: new Map<string, number>(), onPick: (s: string) => { picked.push(s); }, onMove };
    return list === "switch" ? <BoardSwitcher {...same} profiles={boards} onClose={() => { closed++; }} />
      : <BoardPicker {...same} boards={boards} routines={routines ? { tab: null, all: false } : null} onPickAll={() => {}} onNew={() => {}} />;
  }
  try {
    await act(async () => root.render(<Host />));
    if (list === "menu") await click($(".select-trigger")!);
    await run();
  } finally {
    await act(async () => root.unmount());
    document.body.innerHTML = "";
  }
}

test.each(["menu", "switch"] as const)("%s: a click on the dots opens the choices, which move the board and pick nothing", (list) => page(list, async () => {
  await click(dots("Studio"));
  expect(choices()).toEqual(["Move up", "Move down", "Move to Less used"]);
  await click($("[data-board-act=down]")!);
  expect(moves).toEqual([]);
  await click($("[data-board-act=up]")!);
  expect(moves).toEqual([{ slug: "studio", order: ["bakery", "studio", "garden", "attic"] }]);
  expect(order()).toStartWith("bakery studio garden |");
  expect(document.body.textContent).toContain("Studio is now 2 of 3 main boards");
  await click($("[data-board-act=group]")!);
  expect(moves[1]).toEqual({ slug: "studio", order: ["bakery", "garden", "studio", "attic"], lessUsed: true });
  expect(order()).toBe("bakery garden | studio attic");
  expect(picked).toEqual([]);
}));

test.each(["menu", "switch"] as const)("%s: Escape closes the choices only, with the focus back on the dots", (list) => page(list, async () => {
  dots("Garden").focus();
  await click(dots("Garden"));
  expect(document.activeElement?.textContent).toBe("Move up");
  await key("Escape");
  expect(choices()).toEqual([]);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Move Garden");
  expect([!!$("[data-board-list]"), closed]).toEqual([true, 0]);
}));

test.each(["menu", "switch"] as const)("%s: Alt and an arrow on the dots move the board, the focus goes along", (list) => page(list, async () => {
  dots("Garden").focus();
  await key("ArrowDown", true);
  expect(order()).toStartWith("bakery studio garden |");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Move Garden");
  await key("ArrowDown", true);
  expect(moves.length).toBe(1);
}));

test.each(["menu", "switch"] as const)("%s: a move doesn't scroll the list to the board you are on", (list) => page(list, async () => {
  scrolledTo = [];
  await click(dots("Studio"));
  await click($("[data-board-act=up]")!);
  await click($("[data-board-act=up]")!);
  expect(order()).toStartWith("studio bakery garden |");
  expect(scrolledTo).not.toContain("Bakery");
}));

test("Schedules: All boards stays first and can't be moved", () => page("menu", async () => {
  const first = $('[role="option"]')!;
  expect(first.textContent).toContain("All boards");
  expect(first.querySelector("button")).toBeNull();
  expect(first.closest("[data-board-row]")).toBeNull();
}, true));

test("Switch board: no dots in a search, and ⋯ only offers the other group", () => page("switch", async () => {
  await type("att");
  expect(document.querySelectorAll(".board-grip").length).toBe(0);
  await click($('[aria-label="Options for Attic"]')!);
  expect(choices()).toEqual(["Move to main boards"]);
  await click($("[data-board-act=group]")!);
  expect(moves).toEqual([{ slug: "attic", order: ["bakery", "garden", "studio", "attic"], lessUsed: false }]);
}));

test("Switch board: Enter in a search opens the best match, not the board that was lit", () => page("switch", async () => {
  await type("a");
  $("input")!.focus();
  await key("Enter");
  expect(picked).toEqual(["attic"]);
}));
