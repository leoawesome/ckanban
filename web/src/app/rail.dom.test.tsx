import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import { find as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

test("the icon column counts only visible Need me cards and marks the page that shows: Team, then Memory", async () => {
  const original = globalThis.fetch;
  const ticket = { id: "t_one", title: "Opal", status: "review", tags: [], createdAt: new Date().toISOString(), body: "" };
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href).pathname;
    if (url.endsWith("/schedules")) return Response.json({ failures: 101 });
    if (url === "/api/profiles") return Response.json([{ slug: "east", name: "east", path: "/east" }]);
    if (url.endsWith("/tickets")) return Response.json({ tickets: [ticket, { ...ticket, id: "t_hidden", tool: true }], doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const get = (s: string) => document.querySelector<HTMLElement>(s);
  try {
    root.render(createElement(App));
    await wait(".rail-schedules .rail-badge");
    get(".rail-memory")!.click();
    await wait(".team-page .mem-tools");
    expect(get(".tp-tabs")).toBeNull();
    expect(get(".board.bento")).toBeNull();
    const current = () => [...document.querySelectorAll(".rail [aria-current]")].map(b => b.getAttribute("aria-label"));
    expect(current()).toEqual(["Memory"]);
    // Every icon has its name beside it on hover, the page showing too. The board count stays in the tip.
    expect(get(".rail-memory .rail-tip")?.textContent).toBe("MemoryG then M");
    expect(get(".rail-new .rail-tip")?.textContent).toBe("New ticketN");
    expect(get(".rail-board .rail-badge")).toBeNull();
    expect(document.querySelectorAll('button[aria-label^="Inbox"]')).toHaveLength(1);
    expect(get(".rail-chat + .rail-inbox")).not.toBeNull();
    expect(get(".rail-browser, .rail-more")).toBeNull();
    expect(get(".rail-settings .rail-tip")?.textContent).toBe("Board settingsG then ,");
    get(".rail-dreaming")!.click();
    await wait(".team-page .drm");
    expect(current()).toEqual(["Dreaming"]);
    expect(get(".mem-tools")).toBeNull();
    history.back();
    await wait(".team-page .mem-tools");
    get(".rail-team")!.click();
    await wait(".team-page .tp-tabs");
    expect(current()).toEqual(["Team"]);
    expect(get(".mem-tools")).toBeNull();
    expect(get(".side-panels, .panel-team")).toBeNull();
    // Back goes page by page to the board.
    history.back();
    await wait(".team-page .mem-tools");
    expect(current()).toEqual(["Memory"]);
    history.back();
    await wait(".board.bento");
    expect(get(".team-page")).toBeNull();
    expect(current()).toEqual(["Board, 1 ticket needs you"]);
    // The board shows its number itself; the name keeps it.
    expect(get(".rail-board .rail-badge")).toBeNull();
    expect(get(".rail-board .rail-tip")?.textContent).toBe("Board · 1 ticket needs youG then B");
    expect(get(".rail-schedules .rail-badge")?.textContent).toBe("99+");
    const explanation = "101 schedules had an error on the last run";
    expect(get(".rail-schedules .rail-tip")?.textContent).toBe("Schedules · " + explanation + "G then S");
    expect(get(".rail-schedules")?.getAttribute("aria-label")).toBe("Schedules, " + explanation);
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});
