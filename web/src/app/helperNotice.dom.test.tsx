import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import { find, settled } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { HelperNotice } = await import("../features/chat/Messages");
const { App } = await import("./App");
import type { HelperStatus } from "../features/helper/helper";

const at = "2026-12-01T08:00:00.000Z";
const ticket = (over: object) => ({ id: "t_1", title: "Bags", body: "", status: "backlog", order: 0, createdAt: at, updatedAt: at, tags: [], needs: [], ...over });

/** The notice's text on a board whose server answers with these tickets; null while it isn't shown. */
async function notice(tickets: object[], doneTotal = 0): Promise<string | null> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const path = new URL(url, location.href).pathname;
    if (path === "/api/profiles") return Response.json([{ slug: "east", name: "East", path: "/demo" }]);
    if (path.endsWith("/tickets")) return Response.json({ tickets, doneTotal });
    if (path === "/api/inbox") return Response.json([]);
    if (path === "/api/helper") return Response.json({ on: true, by: { name: "claude", label: "claude" }, night: { start: "23:00", end: "07:00" }, notice: true, line: "", lines: {}, lineMsg: {}, runs: [], waiting: 0, failures: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    root.render(createElement(App));
    await find(".col-backlog");
    await settled(50);
    return document.querySelector(".helper-notice > span")?.textContent ?? null;
  } finally {
    root.unmount();
    document.body.innerHTML = "";
    globalThis.fetch = original;
  }
}

test("a new board says nothing about alerts before a ticket finished or needs the user", async () => {
  expect(await notice([])).toBeNull();
  expect(await notice([ticket({})])).toBeNull();
  expect(await notice([ticket({ status: "in_progress", running: true })])).toBeNull();
});

test("the notice about alerts comes with the first ticket that finished or needs the user", async () => {
  const words = /^@claude tells you when something needs you\. Urgent things come at once, the rest in a summary\. Your night is 23:00 to 07:00\. This (Mac|computer) must be on and awake\.$/;
  expect(await notice([ticket({ status: "done" })], 1)).toMatch(words);
  expect(await notice([ticket({ status: "review" })])).toMatch(words);
  expect(await notice([ticket({ status: "planning", attention: { kind: "questions", label: "Answer 1 question", since: at } })])).toMatch(words);
});

test("finished tickets the page hasn't loaded count too", async () => {
  expect(await notice([ticket({})], 4000)).toContain("tells you when something needs you");
});

test("with nobody watching the alerts the notice keeps its words", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  flushSync(() => root.render(createElement(HelperNotice, { status: { on: false, by: null, night: { start: "23:00", end: "07:00" } } as HelperStatus, onSettings() {}, onSeen() {} })));
  expect(host.querySelector("span")?.textContent).toStartWith("Notifications now come grouped. Your teammate sends");
  root.unmount();
});
