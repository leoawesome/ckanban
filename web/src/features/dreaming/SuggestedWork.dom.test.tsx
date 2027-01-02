import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import { settled } from "../../lib/pageWait";

GlobalRegistrator.register({ width: 1280, height: 800 });
afterAll(() => GlobalRegistrator.unregister());
let live = null as { onmessage?: (e: { data: string }) => void } | null;
Object.assign(globalThis, { EventSource: class { constructor() { live = this as typeof live; } addEventListener() {} close() {} }, BroadcastChannel: undefined });
const { SuggestedWork } = await import("./SuggestedWork");
const { useSuggestions } = await import("./useSuggestions");
const { Toaster } = await import("../../components/toast");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");

const year = new Date().getFullYear();
const idea = (id: string, title: string) => ({ id, title, why: `${title} is slow today.`, size: "Small", at: new Date(year, 11, 27, 21, 40).toISOString(), from: { ticketId: "t_20261220_ab12", title: "Bigger cart" } });
const TWO = { on: true, items: [idea("i1", "Faster cart"), idea("i2", "Undo for a cake")], started: 5, offered: 14, since: new Date(year, 11, 24, 0, 30).toISOString() };
const left = (...ids: string[]) => ({ ...TWO, items: TWO.items.filter((i) => ids.includes(i.id)) });

let close = () => {};
afterEach(() => close());
async function box(answer: (call: string) => unknown) {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const body = init?.body ? String(init.body) : "{}";
    const call = `${init?.method ?? "GET"} ${path.replace("/api/dreaming", "")}${body === "{}" ? "" : ` ${body}`}`;
    calls.push(call);
    const v = await answer(call);
    return v instanceof Response ? v.clone() : Response.json(v);
  }) as typeof fetch;
  function Host() {
    const s = useSuggestions("shop");
    return <>{s.value && <SuggestedWork slug="shop" value={s.value} onChange={s.put} onReload={() => void s.load()} />}<Toaster /></>;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  flushSync(() => root.render(<Host />));
  await settled(20);
  close = () => { root.unmount(); host.remove(); globalThis.fetch = original; close = () => {}; };
  const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)?.trim() === name)!;
  return {
    calls, button, titles: () => [...document.querySelectorAll(".sugg-title")].map((t) => t.textContent),
    text: () => document.body.textContent!, click: async (name: string) => { button(name).click(); await settled(20); },
    event: async (profile: string) => { live!.onmessage!({ data: JSON.stringify({ type: "suggestions.updated", profile }) }); await settled(20); },
  };
}

test("each idea says why, how big it is and where it came from", async () => {
  const p = await box(() => TWO);
  expect(p.titles()).toEqual(["Faster cart", "Undo for a cake"]);
  expect(document.querySelector(".sugg-item")!.textContent).toBe("Faster cartFaster cart is slow today.Small · from “Bigger cart”Not nowStart");
});

test("nothing to suggest, a board that can't say, and one it is off for draw nothing", async () => {
  for (const v of [{ ...TWO, items: [] }, { ...TWO, on: false, items: [] }, Response.json({ error: "not found" }, { status: 404 })]) {
    await box(() => v);
    expect(document.querySelector(".sugg")).toBe(null);
    expect(document.body.textContent).toBe("");
    close();
  }
});

test("Start and Not now answer once and can be undone", async () => {
  let now: object = TWO;
  const p = await box((c) => (now = c.endsWith("i1/start") ? { ...left("i2"), ticketId: "t_1" } : c.endsWith("i2/no") ? left() : c.endsWith("i2/undo") ? left("i2") : now));
  p.button("Start: Faster cart").click();
  p.button("Start: Faster cart")?.click();
  await settled(20);
  expect(p.calls.filter((c) => c.startsWith("POST"))).toEqual(["POST /suggestions/shop/i1/start"]);
  expect(p.titles()).toEqual(["Undo for a cake"]);
  expect(p.text()).toContain("Moved to Planning: Faster cart");
  await p.click("Not now: Undo for a cake");
  expect(p.titles()).toEqual([]);
  expect(p.text()).toContain("Won’t be suggested again: Undo for a cake");
  // The Undo of that message.
  [...document.querySelectorAll<HTMLElement>(".toast")].find((t) => t.textContent!.includes("Undo for a cake"))!.querySelector<HTMLButtonElement>(".toast-action")!.click();
  await settled(20);
  expect(p.calls.at(-1)).toBe("POST /suggestions/shop/i2/undo");
  expect(p.titles()).toEqual(["Undo for a cake"]);
});

test("one answered on another device goes: by the live event, and when a tap comes too late", async () => {
  let now: object = TWO;
  const p = await box((c) => (c.startsWith("POST") ? Response.json({ error: "This suggestion was already answered." }, { status: 409 }) : now));
  await p.event("other");
  expect(p.calls).toHaveLength(1);
  now = left("i2");
  await p.click("Start: Faster cart");
  expect(p.text()).toContain("This suggestion was already answered.");
  expect(p.titles()).toEqual(["Undo for a cake"]);
  now = left();
  await p.event("shop");
  expect(p.titles()).toEqual([]);
});

test("the menu says how many were started and turns suggestions off for this board", async () => {
  const p = await box((c) => (c.startsWith("PATCH") ? {} : TWO));
  await p.click("More for suggestions");
  expect(document.querySelector("[role=menu]")!.textContent).toBe("5 of 14 started since 24 DecTurn off suggestions");
  await p.click("Turn off suggestions");
  expect(p.calls.at(-1)).toBe('PATCH  {"suggest":{"shop":false}}');
  expect(p.titles()).toEqual([]);
});
