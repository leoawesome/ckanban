// A task's side panel over its main ticket, in the real chat: files open over the panel, with the task's own files.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { Ticket } from "../../lib/api";
import { settled, until as wait } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/board/t_main?sheet=t_task" });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class extends EventTarget { close() {} } });
const at = "2026-12-24T08:01:00.000Z";
const TASK_FILE = "/data/t_task/outputs/report.md";
/** The task's outputs; the main ticket has none. */
let names: string[] = [];
let mockups: string[] | undefined;
const asked: string[] = [];
globalThis.fetch = (async (path: unknown, init?: RequestInit) => {
  const u = new URL(String(path), location.href), p = u.pathname, task = p.includes("/t_task/");
  if (p === "/api/mac-files/find") {
    const { ticket, paths } = JSON.parse(String(init?.body));
    asked.push(ticket);
    return Response.json({ found: ticket === "t_task" && paths.includes(TASK_FILE) ? { [TASK_FILE]: { root: "outputs", rel: "report.md", path: TASK_FILE, kind: "file", runs: false } } : {} });
  }
  if (p.endsWith("/file")) return Response.json({ path: "report.md", dir: "/data/t_task/outputs", root: "outputs", size: 5, content: u.searchParams.get("ticket") === "t_task" ? "The task's words" : "Not the task's", text: "The task's words", version: "v1", editable: true });
  if (p.endsWith("/outputs")) return Response.json(task ? names.map((name) => ({ name, size: 10, updatedAt: at })) : []);
  if (p.endsWith("/status")) return Response.json(null);
  return Response.json({ runs: [], files: [], options: [], messages: [], start: 0, entries: task ? [
    { uuid: "a", role: "user", kind: "text", text: "Write it.", at: "2026-12-24T08:00:00.000Z" },
    { uuid: "b", role: "assistant", kind: "text", text: `Written: ${TASK_FILE}`, at, mockups },
  ] : [] });
}) as unknown as typeof fetch;

const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Chat } = await import("./Chat");
const { recentOutputs } = await import("../files/outputsOnce");
/** Ends before the test does, so a missing thing says its name. */
const until = <T,>(read: () => T | null | undefined | false) => wait(read, 4000);
const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const ticket = (id: string, more: object) => ({ id, title: id, status: "review", sessionId: "s", body: "", tags: [], createdAt: at, outputDir: `/data/${id}/outputs`, ...more }) as unknown as Ticket;
const tickets = [ticket("t_main", { main: true }), ticket("t_task", { parentId: "t_main", partOf: "t_main", tool: true })];
let root: ReturnType<typeof createRoot>;
async function open(files: string[], pages?: string[]) {
  names = files;
  mockups = pages;
  history.replaceState(null, "", "#/board/t_main?sheet=t_task");
  // The list is shared for 5 seconds after an open: ask anew.
  await recentOutputs("board", "t_task");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(Chat, { slug: "board", ticket: tickets[0], tickets, onOpenTicket() {}, onError() {}, onOpenOutput() {} }));
  await until(() => get(".task-sheet .reply-text"));
}
afterEach(async () => { root.unmount(); await settled(); document.body.innerHTML = ""; });
const esc = async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await settled(); };

test("Open on a file under an answer shows it over the panel; Back to the chat and Esc close only the file", async () => {
  await open(["report.md"]);
  (await until(() => get(".task-sheet .chat-file .view"))).click();
  const file = await until(() => get(".task-sheet > .file-viewer"));
  await until(() => file.textContent!.includes("The task's words"));
  get(".file-viewer .output-back")!.click();
  await until(() => !get(".file-viewer"));
  expect(get(".task-sheet")).not.toBeNull();
  get(".task-sheet .chat-file .view")!.click();
  await until(() => get(".file-viewer"));
  await esc();
  expect([!!get(".file-viewer"), !!get(".task-sheet")]).toEqual([false, true]);
  await esc();
  expect(get(".task-sheet")).toBeNull();
});

test("a path of the task's own file in its answer is a link that opens it over the panel", async () => {
  await open([]);
  (await until(() => get(".task-sheet .reply-text a.path-chip"))).click();
  await until(() => get(".task-sheet > .file-viewer")?.textContent!.includes("The task's words"));
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.every((t) => t === "t_task")).toBe(true);
});

test("more files unfold in the panel, which has no Outputs tab, and a mockup opens over it", async () => {
  await open(Array.from({ length: 10 }, (_, i) => `doc-${i}.md`), ["home.html"]);
  (await until(() => get(".task-sheet .chat-files-head"))).click();
  const more = await until(() => get(".task-sheet .chat-more-files"));
  expect(more.textContent).toBe("+2 more files");
  more.click();
  await until(() => document.querySelectorAll(".task-sheet .chat-file").length === 10);
  expect(get(".chat-more-files")).toBeNull();
  get(".task-sheet .chat-mockup")!.click();
  expect((await until(() => get(".task-sheet > .file-viewer"))).getAttribute("aria-label")).toBe("home.html");
});

test("text of a file that isn't saved: a click beside the panel asks first", async () => {
  await open([]);
  (await until(() => get(".task-sheet .reply-text a.path-chip"))).click();
  (await until(() => [...document.querySelectorAll<HTMLElement>(".file-viewer button")].find((b) => b.textContent!.trim() === "Edit"))).click();
  const area = await until(() => get<HTMLTextAreaElement>(".file-edit textarea"));
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Mine");
  area.dispatchEvent(new Event("input", { bubbles: true }));
  await settled();
  get(".task-sheet-scrim")!.click();
  await until(() => get("[role=alertdialog]"));
  expect(get<HTMLTextAreaElement>(".file-edit textarea")!.value).toBe("Mine");
  [...document.querySelectorAll<HTMLElement>("[role=alertdialog] button")].at(-1)!.click();
  await until(() => !get(".task-sheet"));
});
