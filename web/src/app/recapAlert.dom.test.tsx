// A tapped alert's ticket or message comes before "Since you left": the window waits until the user is back on the board.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { openAlert } = await import("../features/helper/push");
const { SEEN_KEY } = await import("../features/recap/recap");
const { App } = await import("./App");

const HOUR = 3_600_000;
const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const recap = () => !!get(".recap-modal");
const back = async () => { history.back(); await settled(60); };
const layers = () => (history.state as { ckLayers?: string[] } | null)?.ckLayers ?? [];
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot> | null = null;
/** The `since` of every request for the window's list. */
let asked: string[] = [];
/** Set: the list's answer waits for it. */
let gate: Promise<void> | null = null;
let away = 0;

async function open(url: string, width: number) {
  window.happyDOM.setViewport({ width, height: 844 });
  history.pushState(null, "", url);
  asked = [];
  gate = null;
  away = Date.now() - 2 * HOUR;
  localStorage.setItem(SEEN_KEY, String(away));
  const at = new Date().toISOString();
  const profiles = ["east", "west"].map((slug) => ({ slug, name: slug, path: `/${slug}` }));
  const ticket = (id: string) => ({ id, title: id, status: "review", tags: [], createdAt: at, updatedAt: at, body: "" });
  globalThis.fetch = (async (path: string) => {
    const { pathname, searchParams } = new URL(path, location.href);
    if (pathname === "/api/profiles") return Response.json(profiles);
    if (searchParams.get("scope") === "since") {
      asked.push(searchParams.get("since")!);
      await gate;
      const row = { ...ticket("t_done"), profile: "east", profileName: "east", group: "finished", line: `List ${asked.length}`, at, changedAt: at };
      return Response.json({ tickets: [row], total: 1, boards: 1, counts: { needs: 0, working: 0, finished: 1 } });
    }
    if (pathname.endsWith("/tickets")) return Response.json({ tickets: [ticket("t_ask"), ticket("t_other")], doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(StrictMode, null, createElement(App)));
  await wait(() => get(".topbar"));
}
afterEach(() => { root?.unmount(); root = null; document.body.innerHTML = ""; globalThis.fetch = original; });
const tap = async (hash: string) => { openAlert(hash); await settled(60); };

for (const width of [390, 1280]) {
  for (const [what, hash] of [["a ticket", "#/east/t_ask"], ["another board's ticket", "#/west/t_ask"], ["a message", "#/~messages/m1"]]) {
    test(`an alert for ${what} with the window up: it closes, and comes back fresh on the board (width ${width})`, async () => {
      await open("/#/east", width);
      await wait(recap);
      const before = asked.length;
      await tap(hash);
      expect(location.hash).toBe(hash);
      expect(recap()).toBe(false);
      expect(asked.length).toBe(before);
      await back();
      await wait(recap);
      expect(location.hash).toBe("#/east");
      expect(asked.length).toBe(before + 1);
      // The same time away, and a list loaded now.
      expect(asked.at(-1)).toBe(new Date(away).toISOString());
      expect(get(".recap-line")!.textContent).toBe(`List ${asked.length}`);
      get(".recap-foot button")!.click();
      await wait(() => !recap() && !layers().length);
      expect(location.hash).toBe("#/east");
    });

    test(`the app opened by an alert for ${what}: the window waits for the board (width ${width})`, async () => {
      await open(`/?from=notif${hash}`, width);
      await settled(60);
      expect(recap()).toBe(false);
      // Closed now, the window is still owed the next time.
      window.dispatchEvent(new Event("pagehide"));
      expect(localStorage.getItem(SEEN_KEY)).toBe(String(away));
      if (hash.includes("messages")) await back();
      else (await wait(() => get(width === 390 ? "aside.panel .phone-back" : 'aside.panel [aria-label="Close"]'))).click();
      await wait(recap);
      expect(asked.at(-1)).toBe(new Date(away).toISOString());
      expect(localStorage.getItem(SEEN_KEY)).not.toBe(String(away));
    });
  }

  test(`an alert tapped while the list loads: the window doesn't cover it (width ${width})`, async () => {
    let go = () => {};
    const slow = new Promise<void>((r) => { go = r; });
    const opening = open("/#/east", width);
    gate = slow;
    await opening;
    await wait(() => asked.length);
    await tap("#/east/t_ask");
    go();
    gate = null;
    await settled(60);
    expect(recap()).toBe(false);
    await back();
    await wait(recap);
    expect(asked.at(-1)).toBe(new Date(away).toISOString());
  });
}

test("a second alert over the first: the window waits for both", async () => {
  await open("/#/east", 390);
  await wait(recap);
  await tap("#/east/t_ask");
  await tap("#/east/t_other");
  await back();
  expect(location.hash).toBe("#/east/t_ask");
  expect(recap()).toBe(false);
  await back();
  await wait(recap);
});

test("an alert over a ticket opened from the window: the window waits, and comes back on the board", async () => {
  await open("/#/east", 390);
  await wait(recap);
  get(".recap-row")!.click();
  await wait(() => location.hash === "#/east/t_done");
  await settled(60);
  await tap("#/east/t_ask");
  await back();
  expect(location.hash).toBe("#/east/t_done");
  expect(recap()).toBe(false);
  await back();
  await wait(recap);
});

test("a ticket simply left open keeps the window over it, and an alert that opens no ticket or message leaves it up", async () => {
  await open("/#/east/t_ask", 1280);
  await wait(recap);
  await tap("#/east?automations");
  expect(recap()).toBe(true);
});
