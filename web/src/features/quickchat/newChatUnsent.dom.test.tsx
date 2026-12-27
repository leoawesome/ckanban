// Messages that couldn't be sent in a new chat follow it once one of them has made it, and outlive the page there.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { until as wait } from "../../lib/pageWait";
import type { Profile } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/sample" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");

const BLIND = "Delivery unknown. Check chat history before retrying.";
const FACE = "teammate:pip";
const at = new Date().toISOString();
const chat = (id: string) => ({ id, title: id, face: FACE, updatedAt: at, createdAt: at });
type Post = { url: string; body: any; answer: (r: Response) => void };
let posts: Post[] = [];
let made: string[] = [];
const original = globalThis.fetch;
const open: (() => void)[] = [];
beforeEach(() => {
  localStorage.clear();
  // Starts in New chat, beside an older one.
  localStorage.setItem(`ckanban.chat.sample|${FACE}`, "");
  posts = [];
  made = ["Older"];
  globalThis.fetch = ((url: string, options: RequestInit = {}) => {
    if (options.method === "POST") return new Promise<Response>((answer) => posts.push({ url, body: JSON.parse(String(options.body)), answer }));
    if (url.split("?")[0]!.endsWith("/chats")) return Promise.resolve(Response.json({ chats: made.map(chat), next: null }));
    return Promise.resolve(Response.json({ entries: [], start: 0 }));
  }) as unknown as typeof fetch;
});
afterEach(() => {
  open.splice(0).forEach((close) => close());
  globalThis.fetch = original;
});

/** A page opened anew, as after a reload: only storage is shared. */
async function page() {
  for (const f of ["./QuickChat", "../chat/SendRecovery"]) delete require.cache[require.resolve(f)];
  const { QuickChatPane }: typeof import("./QuickChat") = await import("./QuickChat");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let gone = false;
  const close = () => { if (!gone) { gone = true; root.unmount(); host.remove(); } };
  open.push(close);
  root.render(createElement(QuickChatPane, {
    profile: { slug: "sample" } as Profile, phone: true, ai: FACE, ais: [{ id: FACE, name: "Pip", teammate: "pip", kind: "claude" } as any],
    onSwitchAi() {}, onChoose() {}, onOpenTicket() {},
  }));
  const box = () => host.querySelector<HTMLTextAreaElement>(".composer textarea")!;
  const strip = () => host.querySelector(".send-recovery")?.textContent ?? "";
  const ui = {
    close, strip,
    title: () => host.querySelector(".qc-title")?.textContent,
    async type(text: string) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
      box().dispatchEvent(new Event("input", { bubbles: true }));
      await wait(() => box().value === text);
    },
    async send(text: string) {
      const n = posts.length;
      await ui.type(text);
      await wait(() => host.querySelector(".composer button[aria-label='Send']:not([disabled])"));
      host.querySelector<HTMLButtonElement>(".composer button[aria-label='Send']")!.click();
      await wait(() => posts.length === n + 1);
    },
    async lose(text: string) {
      await ui.send(text);
      posts.at(-1)!.answer(new Response("gone", { status: 502 }));
      // The strip shows only the oldest one.
      await wait(() => strip().includes(BLIND));
      await wait(() => host.querySelector("[aria-label='Retry failed message']:not([disabled])"));
    },
    async retry() {
      // A tap just after one message took another's place is not taken.
      await Bun.sleep(750);
      const n = posts.length;
      host.querySelector<HTMLButtonElement>("[aria-label='Retry failed message']")!.click();
      await wait(() => posts.length === n + 1);
    },
    async newChat() {
      const before = box();
      host.querySelector<HTMLButtonElement>('[aria-label="New chat"]')!.click();
      await wait(() => box() && box() !== before);
    },
    async open(id: string) {
      host.querySelector<HTMLButtonElement>('[aria-label="History"]')!.click();
      const row = () => Array.from(document.querySelectorAll<HTMLButtonElement>(".qc-row")).find((r) => r.textContent!.includes(id));
      await wait(row);
      row()!.click();
      await wait(() => ui.title() === id);
    },
  };
  await wait(() => ui.title() === "New chat" && box());
  return ui;
}
const make = (post: Post, id: string) => {
  made.unshift(id);
  post.answer(Response.json(chat(id)));
};
const kept = () => Object.keys(localStorage).filter((k) => k.startsWith("ckanban.sending."));

test("the other unsent messages follow the chat the first one made, also after a reload, in order and once each", async () => {
  const a = await page();
  await a.lose("Plan the picnic");
  await a.lose("Bring the blue bags");
  await a.lose("Ask Robin too");
  await a.retry();
  make(posts[3]!, "Picnic");
  await wait(() => a.title() === "Picnic");
  expect(posts).toHaveLength(4);
  a.close();

  // The page opens at the chat it had open: the made one.
  localStorage.setItem(`ckanban.chat.sample|${FACE}`, "");
  const b = await page();
  expect(b.strip()).toBe("");
  await b.open("Picnic");
  await wait(() => b.strip().includes("Bring the blue bags"));
  expect(b.strip()).toContain(BLIND);
  expect(posts).toHaveLength(4);
  await b.retry();
  const { requestId } = posts[4]!.body;
  expect(requestId).toBeString();
  // Straight to its chat: no question whom it is for.
  expect(posts[4]).toMatchObject({ url: "/api/profiles/sample/chats/Picnic/messages", body: { text: "Bring the blue bags", expectedFace: FACE } });
  // An unclear end again: the same id.
  posts[4]!.answer(new Response("gone", { status: 502 }));
  await wait(() => !b.strip().includes("Retrying"));
  await b.retry();
  expect(posts[5]!.body.requestId).toBe(requestId);
  posts[5]!.answer(Response.json(chat("Picnic")));
  await wait(() => !b.strip().includes("Bring the blue bags"));
  await b.retry();
  expect(posts[6]).toMatchObject({ url: "/api/profiles/sample/chats/Picnic/messages", body: { text: "Ask Robin too" } });
  posts[6]!.answer(Response.json(chat("Picnic")));
  await wait(() => !b.strip());
  expect(kept()).toEqual([]);
  expect(posts).toHaveLength(7);
}, 40_000);

test("New chat pressed while the first is on its way: what was written since stays in New chat", async () => {
  const a = await page();
  await a.lose("Plan the picnic");
  await a.lose("Bring the blue bags");
  await a.retry();
  await a.newChat();
  await a.send("Paint the fence");
  make(posts[2]!, "Picnic");
  await wait(() => kept().length === 1);
  posts[3]!.answer(new Response("gone", { status: 502 }));
  await wait(() => a.strip().includes("Paint the fence"));
  expect(a.title()).toBe("New chat");
  expect(a.strip()).not.toContain("Bring the blue bags");
  await a.open("Picnic");
  await wait(() => a.strip().includes("Bring the blue bags"));
  expect(a.strip()).not.toContain("Paint the fence");
}, 40_000);

test("another chat opened while the first is on its way: the second waits in the new chat, not in the open one", async () => {
  const a = await page();
  await a.lose("Plan the picnic");
  await a.lose("Bring the blue bags");
  await a.retry();
  await a.open("Older");
  make(posts[2]!, "Picnic");
  await wait(() => kept().length === 1);
  expect([a.title(), a.strip()]).toEqual(["Older", ""]);
  a.close();
  localStorage.setItem(`ckanban.chat.sample|${FACE}`, "");
  const b = await page();
  await b.open("Picnic");
  await wait(() => b.strip().includes("Bring the blue bags"));
}, 40_000);
