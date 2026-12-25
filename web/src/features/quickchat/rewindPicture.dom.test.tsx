// Rewind and Fork from here in a quick chat give a message's picture back as a picture.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { until } from "../../lib/pageWait";
import type { Profile } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/sample" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QuickChatPane } = await import("./QuickChat");

const PIC = "0123456789abcdef0123456789abcdef.png";
const sent = `Like this ![Image 1](/Users/x/my boards/sample/attachments/${PIC})`;
const at = new Date().toISOString();
const chat = (id: string) => ({ id, title: id, face: "teammate:pip", updatedAt: at, createdAt: at, started: true });
const posts: string[] = [];
globalThis.fetch = (async (u: string, init: RequestInit = {}) => {
  const path = new URL(u, location.href).pathname;
  if (init.method === "POST") {
    posts.push(path.split("/").at(-1)!);
    if (path.endsWith("/rewind")) return Response.json({ text: sent, restored: 0, messages: 1, files: 0, undo: true });
    if (path.endsWith("/rewind-undo")) return Response.json({ messages: 1, files: 0, filesRestored: false, filesReason: "quick-chat" });
    if (path.endsWith("/fork")) return Response.json({ id: "Copy", text: sent, chat: chat("Copy") });
    return Response.json({});
  }
  if (path.endsWith("/rewind")) return Response.json({ blocked: null, files: null, filesReason: "quick-chat" });
  if (path.endsWith("/rewind-undo")) return Response.json({ available: false });
  if (path.endsWith("/conversation")) return Response.json({ start: 0, total: 1, entries: path.includes("Copy") ? [] : [{ uuid: "m1", role: "user", kind: "text", text: sent, at, rewind: true }] });
  if (path.endsWith("/chats")) return Response.json({ chats: [chat("Bravo")], next: null });
  return Response.json({ entries: [], start: 0 });
}) as unknown as typeof fetch;

let root: ReturnType<typeof createRoot>;
const box = () => document.querySelector<HTMLTextAreaElement>(".composer textarea");
/** The message with its picture: a short name in the words, and the picture itself under them. */
const whole = () => box()?.value === "Like this [Image 1]" && document.querySelector(`.composer img[src*="/api/attachments/${PIC}"]`);
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === label);
const press = async (label: string) => (await until(() => button(label), 5000, label)).click();
beforeEach(() => {
  localStorage.clear();
  posts.length = 0;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(QuickChatPane, {
    profile: { slug: "sample" } as Profile, phone: true, ai: "teammate:pip", ais: [{ id: "teammate:pip", name: "Pip", teammate: "pip", kind: "claude" } as any],
    onSwitchAi() {}, onChoose() {}, onOpenTicket() {},
  }));
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; });

test("Rewind; Undo rewind takes it out of the box again", async () => {
  await press("Rewind to before this message");
  await press("Rewind chat");
  await until(whole, 5000, "the picture in the box");
  await press("Undo rewind");
  await until(() => box()?.value === "", 5000, "the empty box");
  expect(posts).toEqual(["rewind", "rewind-undo"]);
});

test("Fork from here", async () => {
  await press("Fork from here");
  await press("Fork");
  await until(() => document.querySelector(".qc-title")?.textContent === "Copy" && whole(), 5000, "the picture in the fork's box");
});

test("Fork's question comes into view, and closing it is fine in a Chrome whose scrollIntoView gives back a promise", async () => {
  const real = Element.prototype.scrollIntoView;
  const moved: string[] = [];
  Element.prototype.scrollIntoView = function () { moved.push(this.className); return Promise.resolve() as unknown as void; };
  try {
    await press("Fork from here");
    await until(() => moved.includes("rewind-confirm fork-confirm"));
    await press("Cancel");
    await until(() => !document.querySelector(".fork-confirm") && box(), 5000, "the chat without the question");
  } finally {
    Element.prototype.scrollIntoView = real;
  }
});
