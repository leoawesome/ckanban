import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import { find as wait, settled, until } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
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
      await until(() => location.hash === "#/west");
      history.back();
      await until(() => location.hash === "#/east");
      await settled(20);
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
    await until(() => !document.querySelector(".recap-body") && !history.state?.ckLayers);
    expect(history.state?.ckLayers).toBeUndefined();
    expect(document.querySelector(".recap-body") === null).toBe(true);
  } finally {
    root.unmount();
    globalThis.fetch = originalFetch;
  }
});

test("back from an answered ticket: a fresh list, the next question has the keyboard, and Show more stays open", async () => {
  history.replaceState(null, "", "#/east");
  window.happyDOM.setViewport({ width: 390, height: 844 });
  const at = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const row = (id: string, group: string) => ({
    id, title: id, status: "review", profile: "east", profileName: "East", group, line: "Shall I send it?", at, changedAt: at,
    ...(group === "needs" ? { attention: { kind: "questions", label: "Needs your answer", since: at } } : {}),
  });
  const finished = Array.from({ length: 30 }, (_, i) => row(`t_f${i}`, "finished"));
  let rows = [row("t_a", "needs"), row("t_b", "needs"), row("t_run", "working"), ...finished];
  let asked = 0;
  let failing = false;
  const originalFetch = globalThis.fetch;
  localStorage.setItem("ckanban.recap.seenAt", String(Date.now() - 7200000));
  globalThis.fetch = (async (url: string) => {
    const { pathname, searchParams } = new URL(url, location.href);
    if (pathname === "/api/profiles") return Response.json([{ slug: "east", name: "East", path: "/demo" }]);
    if (searchParams.get("scope") === "since") {
      asked++;
      if (failing) return Response.json({ error: "offline" }, { status: 500 });
      const count = (g: string) => rows.filter((r) => r.group === g).length;
      const counts = { needs: count("needs"), working: count("working"), finished: count("finished") && 128 };
      return Response.json({ tickets: rows, total: counts.needs + counts.working + counts.finished, boards: 1, counts });
    }
    if (pathname.endsWith("/tickets")) return Response.json({ tickets: rows.map((r) => ({ ...r, tags: [], createdAt: at, updatedAt: at, body: "" })), doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const shown = () => [...document.querySelectorAll(".recap-row")].map((r) => r.querySelector(".recap-title")!.textContent);
  const visit = async (id: string) => {
    [...document.querySelectorAll<HTMLButtonElement>(".recap-row")].find((r) => r.querySelector(".recap-title")!.textContent === id)!.click();
    await until(() => location.hash === `#/east/${id}` && !document.querySelector(".recap-modal"));
  };
  const focused = () => document.activeElement?.querySelector(".recap-title")?.textContent;
  try {
    root.render(createElement(StrictMode, null, createElement(App)));
    await wait(".recap-body");
    expect(shown()).toEqual(["t_a", "t_b", "t_run", "t_f0", "t_f1", "t_f2", "t_f3", "t_f4"]);
    expect(document.querySelector(".recap-line")!.textContent).toBe("2h ago · Shall I send it?");
    expect(document.querySelector(".recap-more") === null).toBe(true);
    document.querySelector<HTMLButtonElement>(".recap-body .show-more-row")!.click();
    await until(() => focused() === "t_f5");
    expect(shown()).toHaveLength(33);
    expect(document.querySelector(".recap-more")!.textContent).toBe("and 98 more in Done");
    await visit("t_a");
    rows = [row("t_b", "needs"), row("t_a", "working"), row("t_run", "working"), ...finished];
    const before = asked;
    history.back();
    await until(() => focused() === "t_b");
    expect(asked).toBe(before + 1);
    expect(document.querySelector(".recap-count")!.textContent).toBe("1");
    expect(shown().slice(0, 3)).toEqual(["t_b", "t_a", "t_run"]);
    expect(shown()).toHaveLength(33);
    // The board can't be reached: the list as it was.
    failing = true;
    await visit("t_f7");
    history.back();
    await until(() => focused() === "t_f7");
    failing = false;
    // Only working tickets are left: the window is done.
    await visit("t_b");
    rows = [row("t_b", "working")];
    history.back();
    await until(() => location.hash === "#/east" && asked === before + 3);
    await settled(500);
    expect(document.querySelector(".recap-modal") === null).toBe(true);
  } finally {
    root.unmount();
    globalThis.fetch = originalFetch;
  }
});
