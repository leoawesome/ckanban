// "Couldn't load ..." goes away by itself when the board answers again: one new try for each error shown, never a loop.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Ticket } from "../../lib/api";
import { settled, until } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 1280, height: 800 });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class extends EventTarget { close() {} } });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { boardDown } = await import("../../lib/boardDown");
const { Chat } = await import("../chat/Chat");
const { Outputs } = await import("../files/Outputs");
const { Changes, useTicketDiff } = await import("../files/Changes");
const { FilesView } = await import("../files/FilesView");
const { UsagePanel, useTicketUsage } = await import("../usage/UsagePanel");

const t = { id: "t1", title: "Test", status: "review", sessionId: "s", body: "", branch: "b", worktree: "/w" } as unknown as Ticket;
const day = "2026-12-25T00:00:00Z";
function ChangesTab() { return createElement(Changes, { slug: "b", ticket: t, state: useTicketDiff("b", t), onSent() {}, onError() {} }); }
function UsageTab() { const { usage, error, reload } = useTicketUsage("b", "t1"); return createElement(UsagePanel, { usage, error, onRetry: reload }); }
/** The tab, the address it asks, and what the board answers there. */
const tabs: [string, RegExp, () => unknown, () => ReturnType<typeof createElement>][] = [
  ["the chat", /\/conversation$/, () => ({ start: 0, entries: [{ uuid: "m", role: "assistant", kind: "text", text: "Hello again.", at: day }] }), () => createElement(Chat, { slug: "b", ticket: t, tickets: [t], onOpenTicket() {}, onError() {} })],
  ["Outputs", /\/outputs$/, () => [{ name: "a.txt", size: 1, updatedAt: day }], () => createElement(Outputs, { slug: "b", ticket: t })],
  ["Changes", /\/diff$/, () => ({ files: [], commits: [], base: "main" }), () => createElement(ChangesTab)],
  ["Files", /\/files$/, () => ({ entries: [{ path: "a.txt", name: "a.txt", type: "file" }] }), () => createElement(FilesView, { slug: "b", ticket: "t1", refreshSignal: 0 })],
  ["Usage", /\/usage$/, () => ({ runs: [], teammates: null }), () => createElement(UsageTab)],
];

const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
/** up: the board answers. broken: this one address never does, though the board's own small check does. */
let up = true, broken = false, asked = 0;
const show = (path: RegExp, answer: () => unknown, el: ReturnType<typeof createElement>) => {
  globalThis.fetch = (async (url: unknown) => {
    const u = new URL(String(url), location.href);
    const mine = path.test(u.pathname);
    if (mine) asked++;
    if (!up || (broken && mine)) throw new TypeError("Failed to fetch");
    if (mine) return Response.json(answer());
    if (/\/files|\/outputs$/.test(u.pathname)) return Response.json([]);
    if (u.pathname.endsWith("/web-pages")) return Response.json({ state: "none" });
    return Response.json(u.pathname.endsWith("/status") ? null : u.pathname === "/api/restart" ? {} : { runs: [], files: [], options: [], entries: [], start: 0 });
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(el);
};
const error = () => document.querySelector(".load-error");
beforeEach(() => { up = true; broken = false; asked = 0; });
afterEach(() => { root.unmount(); document.body.innerHTML = ""; boardDown.answered(); globalThis.fetch = original; });

for (const [name, path, answer, el] of tabs) {
  test(`${name}: the error goes and the content is there once the board answers again`, async () => {
    up = false;
    show(path, answer, el());
    await until(error);
    expect(error()!.textContent).toContain("The board isn't answering.");
    up = true;
    boardDown.answered();
    await until(() => !error(), 2000, "the error to go");
  });

  test(`${name}: a request that keeps failing is asked once more, not for ever; Retry earns one more try`, async () => {
    broken = true;
    show(path, answer, el());
    await until(error);
    await settled(300);
    expect(asked).toBe(2);
    expect(!!error()).toBe(true);
    // The board comes and goes: still no new try.
    boardDown.suspect();
    await settled(100);
    expect(asked).toBe(2);
    error()!.querySelector("button")!.click();
    await until(() => asked >= 3 && error());
    await settled(300);
    expect(asked).toBe(4);
  });
}

test("Outputs: a file that couldn't be read shows its words once the board answers again", async () => {
  const names = ["a.txt", "b.txt"];
  show(/\/outputs$/, () => names.map((name) => ({ name, size: 1, updatedAt: day })), createElement(Outputs, { slug: "b", ticket: t }));
  const board = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => up && /[ab]\.txt/.test(url) ? new Response(`words of ${url.match(/[ab]\.txt/)![0]}`) : board(url, init)) as unknown as typeof fetch;
  const body = () => document.querySelector(".output-body")?.textContent;
  await until(() => body() === "words of a.txt");
  up = false;
  document.querySelector<HTMLElement>(".output-file[title^='b.txt']")!.click();
  await until(() => body()?.startsWith("Could not load"));
  expect(body()).toContain("The board isn't answering.");
  up = true;
  boardDown.answered();
  await until(() => body() === "words of b.txt", 2000, "the file's words");
});

for (const what of ["file", "folder"] as const) test(`Files: an open ${what} loads again by itself, is asked once more when it keeps failing, and Retry works`, async () => {
  const path = what === "file" ? "a.txt" : "sub";
  const mine = (url: URL) => (what === "file" ? url.pathname.endsWith("/file") : url.pathname.endsWith("/files")) && url.searchParams.get("path") === path;
  let up = false, asked = 0;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  globalThis.fetch = (async (u: string) => {
    const url = new URL(u, location.href);
    if (mine(url)) {
      asked++;
      if (!up) throw new TypeError("Failed to fetch");
      return Response.json(what === "file" ? { path, content: "words here", size: 10, binary: false, tooLarge: false } : { entries: [{ path: "sub/in.txt", name: "in.txt", type: "file" }] });
    }
    return Response.json(url.pathname.endsWith("/files") ? { entries: [{ path, name: path, type: what === "file" ? "file" : "dir" }] } : {});
  }) as unknown as typeof fetch;
  root.render(createElement(FilesView, { slug: "b", ticket: "t1", refreshSignal: 0 }));
  const row = await until(() => document.querySelector<HTMLElement>(`[data-path="${path}"]`));
  row.click();
  await until(error);
  await settled(300);
  // This address never answers though the board's own small check does: one new try, not a loop.
  expect(asked).toBe(2);
  expect(error()!.textContent).toContain("The board isn't answering.");
  for (let i = 0; i < 3; i++) { boardDown.suspect(); await settled(50); }
  expect(asked).toBe(2);
  up = true;
  error()!.querySelector("button")!.click();
  await until(() => document.body.textContent!.includes(what === "file" ? "words here" : "in.txt"));
  expect(error()).toBeNull();
});

test("Files: the open file and a folder both come back once the board answers", async () => {
  let up = true;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  globalThis.fetch = (async (u: string) => {
    if (!up) throw new TypeError("Failed to fetch");
    const url = new URL(u, location.href), path = url.searchParams.get("path");
    if (url.pathname.endsWith("/file")) return Response.json({ path, content: "words here", size: 10, binary: false, tooLarge: false });
    if (path === "sub") return Response.json({ entries: [{ path: "sub/in.txt", name: "in.txt", type: "file" }] });
    return Response.json(url.pathname.endsWith("/files") ? { entries: [{ path: "a.txt", name: "a.txt", type: "file" }, { path: "sub", name: "sub", type: "dir" }] } : {});
  }) as unknown as typeof fetch;
  root.render(createElement(FilesView, { slug: "b", ticket: "t1", refreshSignal: 0 }));
  await until(() => document.querySelector('[data-path="sub"]'));
  up = false;
  boardDown.suspect();
  document.querySelector<HTMLElement>('[data-path="a.txt"]')!.click();
  document.querySelector<HTMLElement>('[data-path="sub"]')!.click();
  await until(() => document.querySelectorAll(".load-error").length === 2);
  up = true;
  boardDown.answered();
  await until(() => document.body.textContent!.includes("words here") && document.querySelector('[data-path="sub/in.txt"]'));
  expect(error()).toBeNull();
});
