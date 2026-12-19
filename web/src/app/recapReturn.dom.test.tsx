import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("../features/looks/builtin", () => ({ BOARD_LOOK: { id: "board" }, BUILTIN_LOOKS: [] }));
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

test.each([
  { width: 1280, switchBoard: false },
  { width: 390, switchBoard: false },
  { width: 1280, switchBoard: true },
])("Since you left returns from tickets only (width $width, switch boards $switchBoard)", async ({ width, switchBoard }) => {
  history.replaceState(null, "", "#/east");
  window.happyDOM.setViewport({ width, height: 844 });
  const at = new Date().toISOString();
  const ticket = { id: "t_one", title: "Sample", status: "backlog", tags: [], createdAt: at, updatedAt: at, body: "" };
  const profiles = [{ slug: "east", name: "East", path: "/demo" }, { slug: "west", name: "West", path: "/west" }];
  const rows = profiles.map(p => ({ ...ticket, profile: p.slug, profileName: p.name, group: "finished", line: "Ready" }));
  const originalFetch = globalThis.fetch;
  localStorage.setItem("ckanban.recap.seenAt", String(Date.now() - 7200000));
  globalThis.fetch = (async (url: string) => {
    const { pathname, searchParams } = new URL(url, location.href);
    if (pathname === "/api/profiles") return Response.json(profiles);
    if (searchParams.get("scope") === "since") return Response.json({ tickets: rows, total: 2, boards: 2, counts: { finished: 2 } });
    if (pathname.endsWith("/tickets")) return Response.json({ tickets: [ticket], doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const wait = async (selector: string) => {
    for (let i = 0; i < 80 && !document.querySelector(selector); i++) await Bun.sleep(10);
    const el = document.querySelector<HTMLElement>(selector);
    expect(el).toBeTruthy();
    return el!;
  };
  try {
    root.render(createElement(StrictMode, null, createElement(App)));
    const body = await wait(".recap-body");
    const [east] = body.querySelectorAll<HTMLButtonElement>(".recap-row");
    body.scrollTop = 120;
    east!.click();
    await wait("aside.panel");
    expect(location.hash).toBe("#/east/t_one");
    if (switchBoard) {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB" }));
      (await wait("#bs-west")).click();
      for (let i = 0; i < 80 && location.hash !== "#/west"; i++) await Bun.sleep(10);
      expect(location.hash).toBe("#/west");
      history.back();
      for (let i = 0; i < 80 && location.hash !== "#/east"; i++) await Bun.sleep(10);
      expect(location.hash).toBe("#/east");
      await Bun.sleep(20);
      expect(document.querySelector(".recap-body") === null).toBe(true);
      return;
    }
    history.back();
    const restored = await wait(".modal-overlay:not([hidden]) .recap-body");
    await wait(".recap-row:focus");
    expect(document.activeElement === restored.querySelector(".recap-row")).toBe(true);
    expect(restored.scrollTop).toBe(120);
    restored.querySelectorAll<HTMLButtonElement>(".recap-row")[1]!.click();
    const close = await wait(width === 390 ? 'aside.panel .phone-back' : 'aside.panel [aria-label="Close"]');
    expect(location.hash).toBe("#/west/t_one");
    expect(document.querySelector(".recap-modal") === null).toBe(true);
    close.click();
    await wait(".modal-overlay:not([hidden]) .recap-row:focus");
    expect(document.activeElement === document.querySelectorAll(".recap-row")[1]).toBe(true);
    expect(location.hash).toBe("#/east");
    (await wait(".recap-foot button")).click();
    for (let i = 0; i < 80 && (document.querySelector(".recap-body") || history.state?.ckLayers); i++) await Bun.sleep(10);
    expect(history.state?.ckLayers).toBeUndefined();
    expect(document.querySelector(".recap-body") === null).toBe(true);
  } finally {
    root.unmount();
    globalThis.fetch = originalFetch;
  }
});
