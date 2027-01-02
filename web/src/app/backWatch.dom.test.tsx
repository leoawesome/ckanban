// Chrome on Android skips a history entry added without a touch, so Back over an open question left the app. Here the
// real dialogs run on a stand-in history that skips the same way, with a stand-in CloseWatcher.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Modal } = await import("../components/Modal");
const { ConfirmDialog } = await import("../components/ConfirmDialog");
const { resetBackEntries } = await import("./backEntry");

/** `made`: entries added without a touch, which Chrome steps over together with the entry they were added from. */
let entries: { state: unknown; skip: boolean }[];
let at = 0;
let touched = false;
/** Whether Back left the app. */
let left = false;
const pop = () => window.dispatchEvent(new Event("popstate"));
const fake = {
  get state() { return entries[at].state; },
  get length() { return entries.length; },
  pushState(state: unknown) {
    if (!touched) entries[at].skip = true;
    entries.splice(at + 1);
    entries.push({ state, skip: false });
    at++;
  },
  replaceState(state: unknown) { entries[at].state = state; },
  go(n: number) { setTimeout(() => { at = Math.max(0, at + n); pop(); }, 0); },
};
Object.defineProperty(globalThis, "history", { configurable: true, value: fake });

let watchers: Watch[] = [];
/** The most alive at once: Chrome would close those together. */
let most = 0;
class Watch {
  onclose: (() => void) | null = null;
  constructor() { watchers.push(this); most = Math.max(most, watchers.length); }
  destroy() { watchers = watchers.filter((w) => w !== this); }
}
/** React closes things as act ends; the module's own steps back land after that. */
const doing = async (fn: () => void) => { await act(async () => fn()); await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
/** The phone's Back button. */
const back = () => doing(() => {
  const w = watchers.at(-1);
  if (w) { w.destroy(); w.onclose?.(); }
  else {
    let to = at - 1;
    while (to >= 0 && entries[to].skip) to--;
    if (to < 0) left = true;
    else { at = to; pop(); }
  }
});
const find = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
/** A tap counts for every entry added in it, and for none after. */
const tap = async (el: HTMLElement) => {
  touched = true;
  await doing(() => { el.dispatchEvent(new Event("pointerup", { bubbles: true })); el.click(); });
  touched = false;
};
const button = (text: string) => [...document.querySelectorAll<HTMLElement>("button")].filter((b) => b.textContent!.startsWith(text)).at(-1)!;
const open = () => [find(".modal:not(.confirm)") && "form", find(".confirm") && "question"].filter(Boolean).join(" + ");

const agent = navigator.userAgent;
const phone = (ua: string) => Object.defineProperty(navigator, "userAgent", { configurable: true, value: ua });
let asked: string[] = [];
let root: ReturnType<typeof createRoot>;
function Page({ self }: { self?: boolean }) {
  const [form, setForm] = useState(false);
  const [more, setMore] = useState(false);
  const [ask, setAsk] = useState(!!self);
  return createElement("div", null,
    createElement("button", { onClick: () => setForm(true) }, "New"),
    ask && createElement(ConfirmDialog, { title: "Unsaved", confirmLabel: "Add", onConfirm() {}, onCancel: () => { asked.push("kept"); setAsk(false); setForm(true); }, children: null }),
    form && createElement(Modal, { title: "Form", guard: true, onClose: () => setForm(false), children: createElement("button", { onClick: () => setMore(true) }, "More") }),
    more && createElement(Modal, { title: "More", className: "more", onClose: () => setMore(false), children: null }));
}
const load = (self = false) => act(async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(Page, { self }));
});
beforeEach(() => {
  window.happyDOM.setInnerWidth(390);
  entries = [{ state: null, skip: false }, { state: null, skip: false }];
  at = 1;
  touched = left = false;
  watchers = [];
  most = 0;
  asked = [];
  resetBackEntries();
  Object.assign(globalThis, { CloseWatcher: Watch });
  phone("Mozilla/5.0 (Linux; Android 10; K) Chrome/144");
});
afterEach(async () => {
  // Unmount closes layers through history.go. Let those steps land on this test’s history.
  await doing(() => root.unmount());
  document.body.replaceChildren();
  phone(agent);
});

test("Android: Back asks, the next Back cancels, and so on; it never leaves the app", async () => {
  await load();
  await tap(button("New"));
  const seen: string[] = [];
  for (let i = 0; i < 6; i++) { await back(); seen.push(open()); }
  expect(seen).toEqual(["form + question", "form", "form + question", "form", "form + question", "form"]);
  expect(left).toBe(false);
  expect(most).toBe(1);
});

test("Android: a question that opens by itself is answered by Back, and the form it opens asks", async () => {
  await load(true);
  await back();
  expect([asked.join(), open(), left]).toEqual(["kept", "form", false]);
  await back();
  expect([open(), left]).toEqual(["form + question", false]);
  await back();
  expect([open(), left]).toEqual(["form", false]);
  expect(most).toBe(1);
});

test("Android: a window opened over a watched form closes alone, and the form still asks", async () => {
  await load();
  await tap(button("New"));
  await back();
  await back();
  await tap(button("More"));
  expect(find(".more")).toBeTruthy();
  expect(watchers).toHaveLength(0);
  await back();
  expect([!!find(".more"), open(), left]).toEqual([false, "form", false]);
  await back();
  expect([open(), left]).toEqual(["form + question", false]);
});

test("Android: Discard after a few Backs leaves no step and no watcher behind", async () => {
  await load();
  await tap(button("New"));
  for (let i = 0; i < 3; i++) await back();
  await tap(button("Discard"));
  expect([open(), at, watchers.length]).toEqual(["", 1, 0]);
});

test("a narrow computer window and an iPhone get no CloseWatcher; Back still cancels, and Esc acts once", async () => {
  phone("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/144");
  await load();
  await tap(button("New"));
  const esc = () => act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await back();
  expect(open()).toBe("form + question");
  await esc();
  expect(open()).toBe("form");
  await esc();
  expect(open()).toBe("form + question");
  expect(most).toBe(0);
});

test("Android: a chat opened without a touch has separate Back steps for the chat and list", async () => {
  const { openBackEntry } = await import("./backEntry");
  await load();
  const closed: string[] = [];
  const list = openBackEntry(() => closed.push("list"), true, false, undefined, true);
  const chat = openBackEntry(() => closed.push("chat"), true, false, undefined, true);
  // Both entries need addresses, even before the first touch (reload, alerts and ticket links).
  expect(at).toBe(3);
  await back();
  expect(closed).toEqual(["chat"]);
  await back();
  expect([closed, at, left]).toEqual([["chat", "list"], 1, false]);
  chat();
  list();
});
