import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response("{}", { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TicketViews } = await import("./TicketViews");

let root: ReturnType<typeof createRoot>;
function mount(element: React.ReactElement) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(element));
}
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

test("the visible strip shows only available views, preserves counts and opens the chosen view", () => {
  const pick = mock(() => {});
  mount(createElement(TicketViews, {
    tab: "chat", tabs: ["chat", "family", "outputs", "usage"],
    labels: { ticket: "Ticket", chat: "Chat", family: "Tasks 5/6", outputs: "Outputs 7", changes: "Changes", usage: "Usage", huddle: "Huddle" },
    onPick: pick,
  }));
  const options = [...document.querySelectorAll<HTMLButtonElement>("[role=tablist] [role=tab]")];
  expect(options.map((o) => o.textContent)).toEqual(["Chat", "Tasks 5/6", "Outputs 7", "Usage"]);
  expect(options[0].getAttribute("aria-selected")).toBe("true");
  act(() => options[2].click());
  expect(pick).toHaveBeenCalledWith("outputs");
  act(() => { options[0].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
  expect(pick).toHaveBeenCalledWith("usage");
  expect(document.activeElement).toBe(options[3]);
});

test("overflow scrolls freely without arrow buttons and reveals keyboard selections", () => {
  const pick = mock(() => {});
  const view = (tab: "chat" | "usage") => createElement(TicketViews, {
    tab, tabs: ["chat", "family", "huddle", "changes", "outputs", "usage"],
    labels: { ticket: "Ticket", chat: "Chat", family: "Tasks 123/456", outputs: "Outputs 789", changes: "Changes", usage: "Usage", huddle: "Huddle" },
    onPick: pick,
  });
  mount(view("chat"));
  const strip = document.querySelector<HTMLElement>("[role=tablist]")!;
  expect(document.querySelectorAll("button:not([role=tab])")).toHaveLength(0);
  Object.defineProperties(strip, { clientWidth: { value: 300 }, scrollWidth: { value: 420 } });
  // Supply layout and clamped scrolling, which happy-dom does not calculate.
  let left = 0;
  Object.defineProperty(strip, "scrollLeft", { get: () => left, set: n => { left = Math.min(120, Math.max(0, n)); } });
  Array.from(strip.children).forEach((button, i) => {
    Object.defineProperties(button, { offsetLeft: { value: i * 70 }, offsetWidth: { value: 70 } });
  });
  for (const position of [120, 20]) {
    strip.scrollLeft = position;
    strip.dispatchEvent(new Event("scroll"));
    act(() => root.render(view("chat")));
    expect(strip.scrollLeft).toBe(position);
  }
  expect(pick).not.toHaveBeenCalled();

  for (const [key, tab, index, position] of [
    ["ArrowLeft", "usage", 5, 120], ["ArrowRight", "chat", 0, 0],
    ["End", "usage", 5, 120], ["Home", "chat", 0, 0],
  ] as const) {
    const selected = strip.querySelector('[aria-selected="true"]')!;
    act(() => { selected.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
    expect(pick).toHaveBeenLastCalledWith(tab);
    act(() => root.render(view(tab)));
    expect(document.activeElement).toBe(strip.children[index]);
    expect(strip.querySelector('[tabindex="0"]')).toBe(strip.children[index]);
    expect(strip.scrollLeft).toBe(position);
  }
});
