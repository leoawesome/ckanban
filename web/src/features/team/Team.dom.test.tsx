import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ width: 390, height: 844 });
afterAll(() => GlobalRegistrator.unregister());
const { TeamTab } = await import("./Team");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");

test("stacked Team returns to the filtered row, falls back to Find after removal and resets across boards", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const original = globalThis.fetch;
  const source = globalThis.EventSource;
  globalThis.EventSource = class extends EventTarget { close() {} } as unknown as typeof EventSource;
  let teammates = Array.from({ length: 17 }, (_, i) => ({
    name: i < 15 ? "zeta-" + i : "alex-" + i, canWork: true, does: "Checks changes",
    runsOn: { ai: "codex" }, counts: { desks: 1, visiting: 0, meetings: 0, tasks: 0, needsYou: 0 }
  }));
  globalThis.fetch = (async (url: string) => Response.json(url.endsWith("teammates") ? { teammates }
    : { lines: [], places: [], teammates: {}, templates: {}, saved: [], cleaned: [], watching: [] })) as typeof fetch;
  const settle = () => Bun.sleep(25);
  const render = async (slug: string) => {
    flushSync(() => root.render(<TeamTab slug={slug} boardName={slug} active openTicket={null} onStartHuddle={() => {}} />));
    await settle();
  };
  const find = () => host.querySelector<HTMLInputElement>("input[type=search]")!;
  const row = () => [...host.querySelectorAll<HTMLButtonElement>(".tp-rows button")].find(b => b.textContent?.includes("zeta-9"))!;
  const busy = () => host.querySelector<HTMLButtonElement>(".tp-fil button:nth-child(2)")!;
  const back = () => host.querySelector<HTMLButtonElement>("[aria-label='Back to the list']")!;
  try {
    await render("sample");
    busy().click();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(find(), "zeta");
    find().dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(host.querySelectorAll("[role=listitem]")).toHaveLength(15);
    const list = host.querySelector<HTMLElement>(".tp-list")!;
    list.scrollTop = 389;
    row().click();
    await settle();
    expect(back()).toBeTruthy();
    back().click();
    await settle();
    expect(find().value).toBe("zeta");
    expect(busy().getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector(".tp-list")!.scrollTop).toBe(389);
    expect(document.activeElement === row()).toBe(true);
    row().click();
    await settle();
    expect(list.hidden).toBe(true);
    teammates = teammates.filter(m => m.name !== "zeta-9");
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    back().click();
    await settle();
    expect(row()).toBeUndefined();
    expect(document.activeElement === find()).toBe(true);
    host.querySelector<HTMLButtonElement>(".tp-rows button")!.click();
    await settle();
    await render("other");
    expect(back()).toBeNull();
    expect(find().value).toBe("");
    expect(busy().getAttribute("aria-pressed")).toBe("false");
  } finally {
    root.unmount();
    host.remove();
    globalThis.fetch = original;
    globalThis.EventSource = source;
  }
});
