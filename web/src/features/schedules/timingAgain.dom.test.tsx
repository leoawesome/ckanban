// The timing check of New schedule: without an answer from the board it is asked again by itself once the board answers,
// one new try for each timing line, never a loop.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class extends EventTarget { close() {} } });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { boardDown } = await import("../../lib/boardDown");
const { SchedulesDialog } = await import("./SchedulesDialog");

/** up: the board answers. broken: the timing check never does, though the board's own small check does. */
let up = true, broken = false;
let asked: string[] = [];
let root: ReturnType<typeof createRoot>;
const original = globalThis.fetch;
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim().startsWith(label));
const field = () => document.querySelector<HTMLInputElement>('[aria-label="Timing line"]')!;
const type = (value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), value);
  field().dispatchEvent(new Event("input", { bubbles: true }));
};
const text = () => document.body.textContent!;
const lost = () => text().includes("Couldn’t check this timing.");
beforeEach(async () => {
  up = true; broken = false; asked = [];
  globalThis.fetch = (async (u: string) => {
    const url = new URL(u, location.href);
    const mine = url.pathname === "/api/cron/preview";
    if (mine) asked.push(url.searchParams.get("expr")!);
    if (!up || (broken && mine)) throw new TypeError("Failed to fetch");
    if (mine) return Response.json({ valid: true, summary: "Every day", next: [], error: null });
    if (url.pathname.endsWith("/schedules")) return Response.json({ total: 0, offset: 0, rows: [], detail: null, finished: 0 });
    if (url.pathname.endsWith("/teammates")) return Response.json({ teammates: [] });
    // The form's other parts (browsers, commands, ...) go without their lists.
    return Response.json({}, { status: url.pathname === "/api/restart" ? 200 : 404 });
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(SchedulesDialog, { profile: { slug: "fern", name: "Fern" } as never, tickets: [], scheduleTick: 0, jobTick: 0, jobFilter: null, onJobFilter() {}, onOpenTicket() {} } as never));
  await until(() => button("New schedule"));
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; boardDown.answered(); globalThis.fetch = original; });

test("the timing is checked again by itself once the board answers", async () => {
  up = false;
  boardDown.suspect();
  button("New schedule")!.click();
  await until(lost);
  up = true;
  boardDown.answered();
  await until(() => text().includes("Every day. Next:"), 2000, "the checked timing");
  expect(lost()).toBe(false);
});

test("a check that keeps failing is asked once more, not for ever; Retry and another timing line earn a new try", async () => {
  broken = true;
  button("New schedule")!.click();
  await until(lost);
  await settled(900);
  expect(asked).toHaveLength(2);
  expect(lost()).toBe(true);
  // The board comes and goes: still no new try.
  boardDown.suspect();
  await settled(400);
  expect(asked).toHaveLength(2);
  button("Retry")!.click();
  await until(() => asked.length >= 3 && lost());
  await settled(900);
  expect(asked).toHaveLength(4);
  button("Custom")!.click();
  await until(field);
  type("5 5 * * *");
  await until(() => asked.length >= 5 && lost());
  await settled(900);
  expect(asked.slice(4)).toEqual(["5 5 * * *", "5 5 * * *"]);
});
