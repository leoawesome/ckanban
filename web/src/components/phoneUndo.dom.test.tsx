import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 390, height: 844 });
afterAll(() => GlobalRegistrator.unregister());
const { toast, dismissToast, Toaster, undoLatest } = await import("./toast");
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.body.appendChild(document.createElement("div"));
const root = createRoot(host);
const ids: number[] = [];
const undone: string[] = [];
const pass = (ms: number) => act(() => { jest.advanceTimersByTime(ms); });
const rows = () => Array.from(host.querySelectorAll(".toast:not(.leaving) .toast-text"), el => el.textContent);
const count = () => host.querySelector<HTMLButtonElement>(".toast-count");
const tap = (el: Element | null) => act(() => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });
const undo = (i = 0) => tap(host.querySelectorAll(".toast:not(.leaving) .toast-action")[i]);
function add(...titles: string[]) {
  for (const title of titles) act(() => {
    ids.push(toast(createElement("b", null, title), { action: { label: "Undo", run: () => undone.push(title) } }));
  });
}
beforeEach(() => {
  jest.useFakeTimers();
  act(() => root.render(createElement(Toaster)));
});
afterEach(() => {
  act(() => { ids.splice(0).forEach(dismissToast); });
  pass(500);
  undone.length = 0;
  jest.useRealTimers();
});

test("three phone Undos leave the next card clear and each restores its own ticket", () => {
  add("A", "B", "C");
  expect(rows()).toEqual(["C"]);
  expect(count()?.textContent).toBe("+2");
  pass(401);
  tap(count());
  expect(rows()).toEqual(["C", "B", "A"]);
  expect(count()?.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector(".toast-action")?.getAttribute("aria-label")).toBe("Undo: C");
  undo(1);
  expect(rows()).toEqual(["C", "A"]);
  pass(401);
  undo();
  expect(count()).toBeNull();
  pass(401);
  undo();
  expect(undone).toEqual(["B", "C", "A"]);
});

test("five phone Undos survive and a double tap restores only one", () => {
  add("A", "B", "C", "D", "E");
  pass(450);
  expect(count()?.textContent).toBe("+4");
  undo();
  pass(200);
  undo();
  expect(undone).toEqual(["E"]);
  pass(250);
  tap(count());
  expect(rows()).toEqual(["D", "C", "B", "A"]);
  act(() => { undoLatest(); });
  expect(undone).toEqual(["E", "D"]);
});

test("folded clocks run separately, opening pauses new arrivals too, touch close resumes with a one second floor", () => {
  add("A");
  pass(1000);
  add("B");
  pass(1500);
  add("C");
  pass(5600);
  expect(count()?.textContent).toBe("+1");
  tap(count());
  pass(10000);
  add("D");
  pass(10000);
  expect(rows()).toEqual(["D", "C", "B"]);
  act(() => count()!.focus());
  tap(count());
  pass(990);
  expect(count()?.textContent).toBe("+2");
  pass(100);
  expect(count()?.textContent).toBe("+1");
  pass(1320); // C had 2400ms left.
  expect(rows()).toEqual(["D"]);
  expect(count()).toBeNull();
  pass(5600);
  expect(rows()).toEqual([]);
});

test("errors and ordinary notes remain below the group, live text is added only once", () => {
  add("A");
  act(() => { ids.push(toast("Failed", { tone: "error" }), toast("Saved")); });
  add("B");
  expect(rows()).toEqual(["B", "Failed", "Saved"]);
  const polite = host.querySelector('[aria-live="polite"]')!;
  const first = polite.firstChild;
  expect(polite.textContent).toBe("ASavedB");
  expect(host.querySelector('[aria-live="assertive"]')?.textContent).toBe("Failed");
  pass(410);
  tap(count());
  expect(polite.firstChild).toBe(first);
  expect(polite.textContent).toBe("ASavedB");
  act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  pass(200);
  expect(rows()).toEqual(["B", "Failed", "Saved"]);
  expect(polite.firstChild).toBe(first);
});

test("opening after six seconds protects the oldest for ten more, keyboard Undo moves focus", () => {
  add("A", "B", "C");
  pass(6000);
  tap(count());
  pass(10000);
  const oldest = host.querySelectorAll<HTMLButtonElement>(".toast-action")[2];
  act(() => { oldest.focus(); oldest.click(); });
  expect(undone).toEqual(["A"]);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Undo: B");
  expect(count()?.getAttribute("aria-expanded")).toBe("true");
  act(() => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
  pass(200);
  expect(rows()).toEqual(["C"]);
  pass(1900);
  expect(rows()).toEqual([]);
});

test("a swipe up dismisses only when closed, sideways dismisses just its row", () => {
  add("A", "B", "C");
  pass(410);
  const swipe = (index: number, x: number, y: number) => {
    const row = host.querySelectorAll(".toast")[index];
    act(() => {
      row.dispatchEvent(Object.assign(new Event("touchstart", { bubbles: true }), { touches: [{ clientX: 100, clientY: 100 }] }));
      row.dispatchEvent(Object.assign(new Event("touchend", { bubbles: true }), { changedTouches: [{ clientX: x, clientY: y }] }));
    });
  };
  tap(count());
  swipe(1, 100, 25);
  expect(rows()).toEqual(["C", "B", "A"]);
  swipe(1, 10, 95);
  expect(rows()).toEqual(["C", "A"]);
  tap(count());
  pass(200);
  swipe(0, 100, 25);
  expect(rows()).toEqual(["A"]);
  expect(undone).toEqual([]);
});

test("desktop keeps the last three", () => {
  act(() => { window.happyDOM.setInnerWidth(1280); });
  add("A", "B", "C", "D", "E");
  expect(rows()).toEqual(["C", "D", "E"]);
  expect(count()).toBeNull();
});

test("a menu sheet anchors the group at the bottom and follows the newest id", () => {
  act(() => { window.happyDOM.setInnerWidth(390); });
  const sheet = document.body.appendChild(document.createElement("div"));
  sheet.className = "sheet-wrap menu-sheet";
  const box = sheet.appendChild(document.createElement("div"));
  box.className = "msg-actions";
  const stack = host.querySelector<HTMLElement>(".toaster")!;
  const rect = (top: number) => new DOMRect(10, top, 360, 58);
  box.getClientRects = () => [rect(770)] as unknown as DOMRectList;
  box.getBoundingClientRect = () => rect(770);
  stack.getBoundingClientRect = () => rect(770);
  document.elementsFromPoint = () => [stack, box];
  try {
    add("A", "B");
    expect(stack.style.bottom).toBe("74px");
    expect(stack.querySelector(".toast-undos")?.hasAttribute("data-newest")).toBe(true);
    act(() => { ids.push(toast("Failed", { tone: "error" })); });
    expect(stack.querySelector(".toast-undos")?.hasAttribute("data-newest")).toBe(false);
    expect(stack.querySelector(".error")?.hasAttribute("data-newest")).toBe(true);
  } finally {
    sheet.remove();
  }
});

test("frame cleanup, explicit dismissal and same replacement leave other Undos intact", async () => {
  const { frameToasts, showToastsOutside } = await import("./toast");
  const frame = frameToasts();
  const action = { label: "Undo", run() {} };
  add("A");
  act(() => {
    ids.push(frame.host.toast("Frame", { action }));
    ids.push(toast("Old", { action, same: "move" }));
    ids.push(toast("New", { action, same: "move" }));
  });
  expect(count()?.textContent).toBe("+2");
  act(() => frame.drop());
  expect(count()?.textContent).toBe("+1");
  act(() => dismissToast(ids.at(-1)!));
  expect(rows()).toEqual(["A"]);
  const calls: (string | number)[] = [];
  showToastsOutside({ toast(text) { calls.push(String(text)); return 42; }, dismiss(id) { calls.push(id); } });
  try {
    dismissToast(toast("Outside", { action }));
    expect(calls).toEqual(["Outside", 42]);
    expect(rows()).toEqual(["A"]);
  } finally {
    showToastsOutside(null);
  }
});
