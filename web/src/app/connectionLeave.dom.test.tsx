// A connection's page never drops a change without a word: ‹, the phone's Back, ✕ and another page all ask, once.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

const get = (s: string) => document.querySelector<HTMLElement>(s);
const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
const press = (key: string) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const saved = {
  id: "k1", name: "Notion", slug: "notion", kind: "mcp", url: "https://example.org/mcp", status: "connected", error: null, readOnly: false,
  ais: { claude: true, codex: true, gemini: true, grok: true }, automations: true, boards: "all", boardNames: [], signedInAt: "2026-12-14T10:00:00Z",
  usedBy: 0, usedByNames: [], replacesClaude: null, movedFrom: null, createdAt: "2026-12-14T10:00:00Z", savedAt: "2026-12-14T10:00:00Z",
};
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  history.pushState(null, "", "#/east");
  const day = new Date().toISOString();
  globalThis.fetch = (async (path: string) => {
    const { pathname } = new URL(path, location.href);
    if (pathname === "/api/profiles") return Response.json([{ slug: "east", name: "east", path: "/east" }]);
    if (pathname === "/api/passes") return Response.json({ passes: [] });
    if (pathname === "/api/connections") return Response.json({ connections: [saved], claude: [], boards: [{ slug: "east", name: "east" }], ais: [] });
    if (pathname.endsWith("/tickets")) return Response.json({ tickets: [{ id: "t_one", title: "Opal", status: "review", tags: [], createdAt: day, updatedAt: day, body: "" }], doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
});
afterEach(() => {
  root.unmount();
  document.body.innerHTML = "";
  globalThis.fetch = original;
});

const codex = () => get('.cx-page [aria-label="Codex"]') as HTMLInputElement | null;
const asked = () => all("[role=alertdialog]").length;
const answer = async (words: string) => {
  all("[role=alertdialog] button").find((b) => b.textContent!.startsWith(words))!.click();
  await wait(() => asked() === 0);
  await settled(30);
};
const back = async () => { history.back(); await settled(40); };
/** Opens Notion's page and switches Codex off. */
const change = async (width: number) => {
  window.happyDOM.setInnerWidth(width);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(".sortable-card, .card"));
  if (width > 720) { press("g"); press("c"); }
  else {
    all(".phone-nav button").find((b) => /^Menu/.test(b.textContent!.trim()))!.click();
    (await wait(() => all(".phone-menu .sheet-item").find((b) => /^Connections/.test(b.textContent!.trim())))).click();
  }
  (await wait(() => get('[aria-label="Manage Notion"]'))).click();
  await wait(() => codex());
  codex()!.click();
  await wait(() => !codex()!.checked);
};

const up = (width: number) => get(width === 390 ? '.phone-page-bar [aria-label="Back"]' : '.cx-page [aria-label="Back to connections"]')!.click();
const closePage = (width: number) => get(width === 390 ? '.phone-page-bar [aria-label="Close"]' : '.cx-page [aria-label="Close"]')!.click();

for (const width of [390, 1280]) {
  test(`${width}: ‹ asks; Cancel keeps the change, Discard goes to the list`, async () => {
    await change(width);
    up(width);
    await wait(() => asked() === 1);
    expect(get("[role=alertdialog] h3")!.textContent).toBe("Discard changes?");
    await answer("Cancel");
    expect(codex()!.checked).toBe(false);
    up(width);
    await wait(() => asked() === 1);
    await answer("Discard");
    expect(!!codex()).toBe(false);
    expect(!!get(".connections-page")).toBe(true);
  });

  test(`${width}: ✕ and another page ask one question, never two`, async () => {
    await change(width);
    for (const leave of [() => closePage(width),
      () => (width > 720 ? get(".rail-team")! : all(".phone-nav button").find((b) => /Board/.test(b.textContent! + b.getAttribute("aria-label")))!).click()]) {
      leave();
      await wait(() => asked() > 0);
      await settled(30);
      expect(asked()).toBe(1);
      await answer("Cancel");
      expect(codex()!.checked).toBe(false);
    }
    closePage(width);
    await wait(() => asked() === 1);
    await answer("Discard");
    expect(asked()).toBe(0);
    expect(!!get(".connections-page")).toBe(false);
  });
}

test("phone: Back asks, and asks again after Cancel; after Discard the next Back leaves the list", async () => {
  await change(390);
  for (let i = 0; i < 2; i++) {
    await back();
    expect(asked()).toBe(1);
    await answer("Cancel");
    expect(codex()?.checked).toBe(false);
  }
  // Back while the question shows answers it with Cancel.
  await back();
  await back();
  expect([asked(), codex()?.checked]).toEqual([0, false]);
  await back();
  await answer("Discard");
  expect([!!codex(), !!get(".connections-page")]).toEqual([false, true]);
  await back();
  expect([!!get(".connections-page"), !!get(".board")]).toEqual([false, true]);
});

test("phone: without a change Back goes to the list at once", async () => {
  await change(390);
  codex()!.click();
  await wait(() => codex()!.checked);
  await back();
  expect([asked(), !!codex(), !!get(".connections-page")]).toEqual([0, false, true]);
});

test("the page is named once on a computer (the top bar does it) and has its heading on a phone", async () => {
  await change(1280);
  codex()!.click();
  get('.cx-page [aria-label="Back to connections"]')!.click();
  const heading = await wait(() => all(".connections-page > h2")[0]);
  expect([heading.textContent, heading.className]).toEqual(["Connections", "sr-only"]);
  root.unmount();
  document.body.innerHTML = "";
  await change(390);
  codex()!.click();
  expect(all('button[aria-label^="Back"]')).toHaveLength(1);
  up(390);
  expect((await wait(() => all(".connections-page > h2")[0])).className).toBe("sr-only");
  expect(get(".phone-page-bar b")?.textContent).toBe("Connections");
});
