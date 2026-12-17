import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response("{}", { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TicketViews } = await import("./TicketViews");
const { ProgressBox } = await import("./ProgressBox");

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

test("progress counts tasks separately from the expanded task's steps and keeps Open task", () => {
  const ticket = { id: "main", main: true, status: "review" } as Ticket;
  const at = "2026-12-13T06:10:00Z";
  const task = { id: "child", partOf: "main", title: "Check phone", status: "in_progress", running: true,
    runStartedAt: at, runPlan: { at, runStartedAt: at, items: [{ text: "Build", state: "done" }, { text: "Check screen", state: "doing" }] } } as Ticket;
  const open = mock(() => {});
  mount(createElement(ProgressBox, { ticket, tickets: [ticket, task], tally: { done: 5, total: 6 }, onOpenTicket: open }));
  expect(document.querySelector(".pg-total")?.textContent).toBe("5 of 6 tasks done");
  act(() => document.querySelector<HTMLButtonElement>(".pg-kid-btn")!.click());
  expect(document.querySelector(".pg-kid-body")?.textContent).toContain("Check screen");
  act(() => document.querySelector<HTMLButtonElement>(".pg-open")!.click());
  expect(open).toHaveBeenCalledWith("child");
  act(() => document.querySelector<HTMLButtonElement>(".pg-head")!.click());
  expect(document.querySelector(".pg-kid-btn")).toBeNull();
});

test("scroll buttons follow overflow without changing the selected view", () => {
  const pick = mock(() => {});
  mount(createElement(TicketViews, {
    tab: "chat", tabs: ["chat", "family", "huddle", "changes", "outputs", "usage"],
    labels: { ticket: "Ticket", chat: "Chat", family: "Tasks", outputs: "Outputs", changes: "Changes", usage: "Usage", huddle: "Huddle" },
    onPick: pick,
  }));
  const strip = document.querySelector<HTMLElement>("[role=tablist]")!;
  const earlier = document.querySelector<HTMLButtonElement>('[aria-label="Earlier tabs"]')!;
  const later = document.querySelector<HTMLButtonElement>('[aria-label="Later tabs"]')!;
  expect(later).toBeTruthy();
  expect(later.hidden).toBe(true);
  Object.defineProperties(strip, { clientWidth: { value: 300 }, scrollWidth: { value: 420 } });
  // Supply layout and clamped scrolling, which happy-dom does not calculate.
  let left = 0;
  Object.defineProperty(strip, "scrollLeft", { get: () => left, set: n => { left = Math.min(120, Math.max(0, n)); } });
  for (const arrow of [earlier, later]) Object.defineProperty(arrow, "offsetWidth", { value: 44 });
  Array.from(strip.children).forEach((button, i) => {
    Object.defineProperties(button, { offsetLeft: { value: i * 70 }, offsetWidth: { value: 70 } });
  });
  strip.dispatchEvent(new Event("scroll"));
  expect(earlier.hidden).toBe(true);
  expect(later.hidden).toBe(false);
  later.click();
  expect(strip.scrollLeft).toBe(95);
  later.click();
  strip.dispatchEvent(new Event("scroll"));
  expect(earlier.hidden).toBe(false);
  expect(later.hidden).toBe(true);
  earlier.click();
  earlier.click();
  expect(strip.scrollLeft).toBe(0);
  expect(pick).not.toHaveBeenCalled();
});
