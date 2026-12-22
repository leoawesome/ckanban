import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

test("Schedules: a board pick stays on the page and tab; All boards ends when the page is left", async () => {
  const original = globalThis.fetch;
  const loop = (board: string) => ({ id: "same", board, name: `${board} watcher`, enabled: true, state: "ok", problems: [], everyMinutes: 5, lastCheckedAt: null,
    lastError: null, service: "Mail", script: "", passes: [], passViews: [], lastItems: [], lastFound: 0, instructions: "", column: "backlog", askClaude: { on: false } });
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    const own = /^\/api\/profiles\/(\w+)\/loops$/.exec(url.pathname);
    if (own) return Response.json({ rows: [loop(own[1])], detail: loop(own[1]), total: 1, offset: 0 });
    if (url.pathname === "/api/routines") return Response.json({ boards: ["east", "west"].map(slug => ({ slug, name: slug, total: 1, finished: 0, batch: null })),
      rows: [loop("east"), loop("west")], detail: loop("east"), total: 2, finished: 0, offset: 0 });
    if (url.pathname === "/api/passes") return Response.json({ passes: [] });
    if (url.pathname === "/api/profiles") return Response.json(["east", "west"].map(slug => ({ slug, name: slug, path: `/${slug}` })));
    if (url.searchParams.get("scope") === "routine") return Response.json({ total: 1, tickets: [{ id: "t_1", title: "Made", status: "backlog", createdAt: "2026-12-01" }] });
    if (url.pathname.endsWith("/tickets")) return Response.json({ tickets: [{ id: "t_1", title: "Made", status: "backlog", tags: [], createdAt: "2026-12-01", updatedAt: "2026-12-01", body: "" }], doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const until = async (ready: () => unknown) => {
    for (let i = 0; i < 150 && !ready(); i++) await Bun.sleep(10);
    if (!ready()) throw Error(`${ready}: ${document.body.textContent?.slice(0, 500)}`);
  };
  const shown = () => document.querySelector(".profile-select .select-value")?.textContent;
  const list = () => [...document.querySelectorAll(".routine-item strong")].map(e => e.textContent).join();
  const tab = () => document.querySelector('.routine-page .segmented [aria-pressed="true"]')?.textContent;
  const pick = async (name: string) => {
    document.querySelector<HTMLElement>(".profile-select .select-trigger")!.click();
    await until(() => document.querySelector('[role="option"]'));
    [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.querySelector(".profile-name")?.textContent === name)!.click();
  };
  const key = (k: string, on: EventTarget = window, meta = false) => on.dispatchEvent(new KeyboardEvent("keydown", { key: k, metaKey: meta, bubbles: true }));
  try {
    root.render(createElement(App));
    await until(() => document.querySelector(".dock-schedules"));
    document.querySelector<HTMLElement>(".dock-schedules")!.click();
    await until(tab);
    expect(document.querySelector(".topbar")?.textContent).not.toContain("Schedules");
    [...document.querySelectorAll<HTMLElement>(".routine-page .segmented button")][1].click();
    await until(() => list() === "east watcher");
    await pick("west");
    await until(() => list() === "west watcher");
    expect([shown(), tab(), location.hash]).toEqual(["west", "Automations", "#/west"]);

    await pick("All boards");
    await until(() => list() === "east watcher,west watcher");
    expect([shown(), location.hash]).toEqual(["All boards", "#/west"]);
    // The board that is current already: back to its items, also with ⌘B.
    key("b", window, true);
    await until(() => document.querySelector(".board-switcher .bs-row.current"));
    document.querySelector<HTMLElement>(".board-switcher .bs-row.current")!.click();
    await until(() => list() === "west watcher");
    expect([shown(), tab()]).toEqual(["west", "Automations"]);

    await pick("All boards");
    await until(() => shown() === "All boards");
    // A saved chat card's "Open in Automations": its item on its own board.
    window.dispatchEvent(new CustomEvent("ckanban:open-automations", { detail: { loopId: "same" } }));
    await until(() => shown() === "west" && list() === "west watcher");

    await pick("All boards");
    await until(() => shown() === "All boards");
    // Another board's ticket, opened and closed: every board again, and the app's board as it was.
    await until(() => document.querySelector(".routine-content .routine-link"));
    expect(document.querySelector(".routine-content .routine-board")?.textContent).toContain("east");
    document.querySelector<HTMLElement>(".routine-content .routine-link")!.click();
    await until(() => location.hash === "#/east/t_1" && document.querySelector("aside.panel"));
    expect(shown()).toBe("All boards");
    document.querySelector<HTMLElement>('aside.panel [aria-label^="Close"]')!.click();
    await until(() => !document.querySelector("aside.panel"));
    await until(() => location.hash === "#/west");
    expect([shown(), tab()]).toEqual(["All boards", "Automations"]);
    document.querySelector<HTMLElement>(".dock-board")!.click();
    await until(() => !document.querySelector(".routine-page"));
    expect([shown(), location.hash]).toEqual(["west", "#/west"]);
    document.querySelector<HTMLElement>(".profile-select .select-trigger")!.click();
    await until(() => document.querySelector('[role="option"]'));
    expect(document.querySelector('[role="listbox"]')?.textContent).not.toContain("All boards");
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});
