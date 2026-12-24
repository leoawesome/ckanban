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
