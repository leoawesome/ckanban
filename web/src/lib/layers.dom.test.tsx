// Which layer Esc closes: the one that lies on top, also when a panel and what is open inside it appear together.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement, Fragment, StrictMode, useRef } = await import("react");
const { createPortal } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { useFocusTrap, useLayer } = await import("./layers");

let closed: string[] = [];
let tops: Record<string, () => boolean> = {};
function Box({ name, base, under, children }: { name: string; base?: boolean; under?: boolean; children?: React.ReactNode }) {
  tops[name] = useLayer(() => closed.push(name), { base, under });
  return createElement(Fragment, null, children);
}
const esc = () => act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
let root: ReturnType<typeof createRoot>;
const draw = (node: React.ReactNode) => act(() => {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(StrictMode, null, node));
});
afterEach(() => { act(() => root.unmount()); root = undefined!; closed = []; tops = {}; });

test("a page opened with a task's panel in its ticket: Esc closes the panel, then the ticket", () => {
  const ticket = (panel: boolean) => createElement(Box, { name: "ticket", base: true }, panel && createElement(Box, { name: "panel" }));
  draw(ticket(true));
  expect([tops.ticket(), tops.panel()]).toEqual([false, true]);
  esc();
  draw(ticket(false));
  esc();
  expect(closed).toEqual(["panel", "ticket"]);
});

test("a ticket opened from a window lies over it, with what opens inside the ticket on top", () => {
  const page = (ticket: boolean) => createElement(Fragment, null,
    ticket && createElement(Box, { key: "t", name: "ticket", base: true }, createElement(Box, { name: "panel" })),
    createElement(Box, { key: "w", name: "window" }));
  draw(page(false));
  draw(page(true));
  expect(Object.entries(tops).filter(([, top]) => top()).map(([n]) => n)).toEqual(["panel"]);
  draw(createElement(Fragment, null, createElement(Box, { key: "t", name: "ticket", base: true }), createElement(Box, { key: "w", name: "window" })));
  esc();
  expect(closed).toEqual(["ticket"]);
});

test("a layer that joins at the bottom stays there", () => {
  draw(createElement(Box, { name: "page", under: true }, createElement(Box, { name: "ticket", base: true })));
  esc();
  expect(closed).toEqual(["ticket"]);
});

/** A ticket (`base`) or a task's panel in it, which draws itself beside the ticket, as TaskSheet.tsx does. */
function Panel({ name, base, children }: { name: string; base?: boolean; children?: React.ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const isTop = useLayer(() => {}, { base });
  useFocusTrap(ref, true, isTop);
  return createPortal(createElement("section", { ref, id: name, tabIndex: -1 }, children), document.body);
}
const focused = () => document.activeElement?.id;

test("a page opened with a task's panel in its ticket: the panel has the keyboard, and the ticket once it closes", () => {
  const ticket = (panel: boolean) => createElement(Panel, { name: "ticket", base: true }, panel && createElement(Panel, { name: "panel" }));
  draw(ticket(true));
  expect(focused()).toBe("panel");
  draw(ticket(false));
  expect(focused()).toBe("ticket");
  // Opened later, from the ticket, it goes back and forth as before.
  draw(ticket(true));
  expect(focused()).toBe("panel");
  draw(ticket(false));
  expect(focused()).toBe("ticket");
});

/** A window with two buttons; the first one is a skipped one in Safari, whose Tab only stops at fields. */
function Win({ name, field }: { name: string; field?: boolean }) {
  const ref = useRef<HTMLElement>(null);
  useFocusTrap(ref, !field);
  return createPortal(createElement("section", { ref, id: name, tabIndex: -1 },
    createElement(field ? "input" : "button", { id: `${name}-first`, autoFocus: field }), createElement("button", { id: `${name}-mid` }), createElement("button", { id: `${name}-last` })), document.body);
}
const frame = () => act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
/** Tab as the browser does it: the key, then (unless the page took it) the browser's own next stop. */
const tab = (to: HTMLElement | null, shiftKey = false) => {
  const e = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
  document.activeElement!.dispatchEvent(e);
  if (!e.defaultPrevented) to ? to.focus() : (document.activeElement as HTMLElement).blur();
};
/** happy-dom draws nothing, so every control counts as seen. */
const seen = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetParent");
const allSeen = () => Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get() { return document.body; } });
afterEach(() => { if (seen) Object.defineProperty(HTMLElement.prototype, "offsetParent", seen); document.querySelectorAll("body > .behind").forEach((x) => x.remove()); });
const behind = () => {
  const el = document.body.appendChild(document.createElement("input"));
  el.className = "behind";
  el.id = "behind";
  return el;
};

test("a Tab that leaves the open window from a control in its middle comes back inside (Safari skips buttons)", async () => {
  allSeen();
  const out = behind();
  draw(createElement(Win, { name: "w" }));
  const at = (id: string) => document.getElementById(id)!;
  at("w-mid").focus();
  tab(out);
  await frame();
  expect(focused()).toBe("w-first");
  at("w-mid").focus();
  tab(null);
  await frame();
  expect(focused()).toBe("w-first");
  at("w-mid").focus();
  tab(out, true);
  await frame();
  expect(focused()).toBe("w-last");
  // A Tab that stays inside is the browser's.
  at("w-first").focus();
  tab(at("w-mid"));
  await frame();
  expect(focused()).toBe("w-mid");
});

test("a Tab in a window under another one doesn't pull the keyboard back down", async () => {
  allSeen();
  const pair = (both: boolean) => createElement(Fragment, null, createElement(Win, { key: "a", name: "a" }), both && createElement(Win, { key: "b", name: "b" }));
  draw(pair(true));
  document.getElementById("a-mid")!.focus();
  tab(document.getElementById("b-first"));
  await frame();
  expect(focused()).toBe("b-first");
});

test("a window opened from a menu that is gone gives the keyboard to the ticket under it, or to what took it meanwhile", () => {
  allSeen();
  const card = behind();
  const page = (menu: boolean, win: boolean) => createElement(Fragment, null, createElement(Panel, { key: "t", name: "ticket", base: true }),
    menu && createElement("button", { key: "m", id: "item" }), win && createElement(Win, { key: "w", name: "window" }));
  const open = () => { draw(page(true, false)); document.getElementById("item")!.focus(); draw(page(false, true)); expect(focused()).toBe("window"); };
  open();
  draw(page(false, false));
  expect(focused()).toBe("ticket");
  open();
  card.focus();
  draw(page(false, false));
  expect(focused()).toBe("behind");
});

test("a closing window doesn't take the keyboard from one that opened meanwhile", () => {
  allSeen();
  const card = behind();
  const page = (ticket: boolean, search: boolean) => createElement(Fragment, null,
    ticket && createElement(Win, { key: "t", name: "ticket" }), search && createElement(Win, { key: "s", name: "search", field: true }));
  draw(page(false, false));
  card.focus();
  draw(page(true, false));
  expect(focused()).toBe("ticket");
  // Esc, then Cmd+K while the ticket still slides away.
  draw(page(true, true));
  expect(focused()).toBe("search-first");
  draw(page(false, true));
  expect(focused()).toBe("search-first");
  // One after the other, each gives it back as before.
  draw(page(false, false));
  expect(focused()).not.toBe("search-first");
});

test("a question on top of a window gives the keyboard back to the button that asked", () => {
  allSeen();
  const card = behind();
  const page = (win: boolean, ask: boolean) => createElement(Fragment, null, win && createElement(Win, { key: "w", name: "w" }), ask && createElement(Win, { key: "q", name: "q" }));
  draw(page(false, false));
  card.focus();
  draw(page(true, false));
  document.getElementById("w-last")!.focus();
  draw(page(true, true));
  expect(focused()).toBe("q");
  draw(page(true, false));
  expect(focused()).toBe("w-last");
  draw(page(false, false));
  expect(focused()).toBe("behind");
});

test("a task's panel opened by its link counts as the one on top: a Tab that leaves it comes back to it", async () => {
  allSeen();
  const out = behind();
  const buttons = (n: string) => [1, 2, 3].map((i) => createElement("button", { key: i, id: `${n}-${i}` }));
  draw(createElement(Panel, { name: "ticket", base: true }, buttons("ticket"), createElement(Panel, { name: "panel" }, buttons("panel"))));
  expect(focused()).toBe("panel");
  document.getElementById("panel-2")!.focus();
  tab(out);
  await frame();
  expect(focused()).toBe("panel-1");
});
