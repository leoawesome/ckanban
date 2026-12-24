// The bars above a new board: one plain line without git, the gh one only where it can help, never two about alerts.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until } from "../lib/pageWait";
import type { RepoKind } from "../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");
const { setHelperStatus } = await import("../features/helper/helper");
import type { HelperStatus } from "../features/helper/helper";

const original = globalThis.fetch;
let root: ReturnType<typeof createRoot> | undefined;
let asked: string[];
beforeEach(() => { asked = []; localStorage.clear(); sessionStorage.clear(); });
afterEach(() => { close(); globalThis.fetch = original; phone(false); });
function close() { root?.unmount(); root = undefined; document.body.innerHTML = ""; }
const phone = (on: boolean) => (window as unknown as { happyDOM: { setViewport(v: { width: number }): void } }).happyDOM.setViewport({ width: on ? 390 : 1280 });

const at = "2026-12-01T08:00:00.000Z";
async function board(health: { git: boolean; gh: boolean }, repo: RepoKind | null) {
  globalThis.fetch = (async (url: string) => {
    const path = new URL(url, location.href).pathname;
    asked.push(path);
    if (path === "/api/profiles") return Response.json([{ slug: "east", name: "East", path: "/demo" }]);
    if (path === "/api/health") return Response.json({ claude: true, ...health });
    if (path === "/api/version-history") return Response.json({ git: health.git, repo });
    if (path.endsWith("/tickets")) return Response.json({ tickets: [{ id: "t_1", title: "Bags", body: "", status: "review", order: 0, createdAt: at, updatedAt: at, tags: [], needs: [] }], doneTotal: 0 });
    if (path === "/api/push") return Response.json({ devices: [] });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await until(() => document.querySelector(".col-backlog, .board") && asked.includes("/api/health"));
  await settled(50);
}
const bar = () => document.querySelector(".tools-banner");

test("without git one plain line, closed for good on this device", async () => {
  await board({ git: false, gh: false }, null);
  expect(bar()!.querySelector("span")!.textContent).toBe("Tickets change the files in your folder directly.");
  bar()!.querySelector("button")!.click();
  await until(() => !bar());
  close();
  // A new tab.
  sessionStorage.clear();
  await board({ git: false, gh: false }, null);
  expect(bar()).toBeNull();
});

test("gh is only offered for a folder with an online copy, without commands on a phone", async () => {
  for (const repo of ["plain", "empty", "local", null] as const) {
    await board({ git: true, gh: false }, repo);
    expect([repo, bar()]).toEqual([repo, null]);
    close();
  }
  await board({ git: true, gh: false }, "remote");
  expect(bar()!.textContent).toContain("gh auth login");
  close();
  phone(true);
  await board({ git: true, gh: false }, "remote");
  expect(bar()!.textContent).toContain("gh (GitHub CLI) is optional");
  expect([!!bar()!.querySelector("code"), bar()!.textContent!.includes("To add it")]).toEqual([false, false]);
});

test("with git and gh there is no line, and nothing is asked about the folder", async () => {
  await board({ git: true, gh: true }, "remote");
  expect([bar(), asked.includes("/api/version-history")]).toEqual([null, false]);
});

test("the notice about alerts waits until this device's question about alerts is answered", async () => {
  const helper = { on: true, by: { name: "claude", label: "claude" }, night: { start: "23:00", end: "07:00" }, notice: true, line: "", lines: {}, lineMsg: {}, runs: [], waiting: 0, failures: 0 } as unknown as HelperStatus;
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { addEventListener() {}, removeEventListener() {}, register: async () => ({}), getRegistration: async () => undefined } });
  Object.assign(window, { isSecureContext: true, PushManager: class {}, Notification: { permission: "default" } });
  Object.assign(globalThis, { Notification: { permission: "default" } });
  try {
    await board({ git: true, gh: true }, "remote");
    setHelperStatus(helper);
    await settled();
    // Before the question is on the page the notice doesn't come first.
    expect(!!document.querySelector(".helper-notice")).toBe(false);
    await until(() => document.querySelector(".push-banner"));
    expect(!!document.querySelector(".helper-notice")).toBe(false);
    [...document.querySelectorAll<HTMLElement>(".push-banner button")].find((b) => b.textContent === "Not now")!.click();
    await until(() => !document.querySelector(".push-banner") && document.querySelector(".helper-notice"));
  } finally {
    close();
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
    delete (window as { PushManager?: unknown }).PushManager;
  }
});
