// Reply on a card and Answer in the Inbox put the cursor in the ticket's message box (a computer, a question in words).
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
let touch = false;
// happy-dom's own keeps the first answer after a resize.
window.matchMedia = ((q: string) => ({ get matches() { return q.includes("pointer: coarse") ? touch : /^\(max-width: 720px\)$/.test(q) && innerWidth <= 720; }, addEventListener() {}, removeEventListener() {} })) as never;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const button = (within: string, words: string) => [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)].find((b) => b.textContent?.startsWith(words));
const inBox = () => !!document.activeElement?.matches(".composer textarea");
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
  root?.unmount();
  document.body.innerHTML = "";
  globalThis.fetch = original;
  history.replaceState(null, "", "#/east");
});

/** The board with one ticket that waits on the user; `reply` is what its newest reply carries. `chat` lets it load. */
async function board({ label = "Needs your answer", kind = "questions", reply = {}, width = 1280 }: { label?: string; kind?: string; reply?: object; width?: number } = {}) {
  window.happyDOM.setInnerWidth(width);
  const at = new Date().toISOString();
  const attention = { kind, label, since: at };
  const ticket = { id: "t_logo", title: "Which logo", status: "review", tags: [], needs: [], createdAt: at, updatedAt: at, body: "", sessionId: "s1", attention,
    session: { lastMessage: { role: "assistant", text: "Which one?", at }, openQuestions: 0 } };
  const entries = [
    { uuid: "u1", at, role: "user", kind: "text", text: "Put our logo on the bags." },
    { uuid: "a1", at, role: "assistant", kind: "text", text: "Which one?", ...reply },
  ];
  let chat!: () => void;
  const loaded = new Promise<void>((r) => { chat = r; });
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href).pathname;
    if (url === "/api/profiles") return Response.json([{ slug: "east", name: "east", path: "/east" }]);
    if (url === "/api/inbox") return Response.json([{ profile: "east", profileName: "East", id: ticket.id, title: ticket.title, ask: "Which one?", attention }]);
    if (url.endsWith("/tickets")) return Response.json({ tickets: [ticket], doneTotal: 0 });
    if (url.endsWith("/conversation")) return loaded.then(() => Response.json({ entries, start: 0 }));
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(".sortable-card .card-act"));
  return chat;
}
/** The chat came and everything it draws is on the page. */
const chatIn = async (chat: () => void) => { chat(); await wait(() => get(".panel-main .reply-text")); await settled(50); };

test("Reply on a card waits for the chat, then puts the cursor in the message box", async () => {
  const chat = await board();
  button(".sortable-card", "Reply")!.click();
  await wait(() => get(".panel-main .composer textarea"));
  await settled(20);
  expect(inBox()).toBe(false);
  await chatIn(chat);
  expect(inBox()).toBe(true);
});

test("Reply on a New reply card does the same; opening the card, ready answers and a phone don't", async () => {
  for (const [how, o, cursor] of [["Reply", {}, true], ["card", {}, false], ["Reply", { reply: { replies: ["The round one"] } }, false], ["Reply", { width: 390 }, false]] as const) {
    const chat = await board({ kind: "reply", label: "Claude replied", ...o });
    if (how === "card") get(".sortable-card .card")!.click();
    else button(".sortable-card", "Reply")!.click();
    await chatIn(chat);
    expect([how, o, inBox()]).toEqual([how, o, cursor]);
    root!.unmount();
    root = null;
    document.body.innerHTML = "";
    history.replaceState(null, "", "#/east");
  }
});

test("opened by the card itself the panel keeps the keyboard, also after an earlier Reply", async () => {
  const chat = await board();
  button(".sortable-card", "Reply")!.click();
  await chatIn(chat);
  expect(inBox()).toBe(true);
  get<HTMLButtonElement>("button[aria-label=Close]")!.click();
  await wait(() => !get(".panel-main"));
  get(".sortable-card .card")!.click();
  await wait(() => get(".panel-main .reply-text"));
  await settled(50);
  expect(inBox()).toBe(false);
});

test("a form or ready answers wait: the focus stays with the panel", async () => {
  for (const reply of [{ questions: [{ question: "Which logo?", options: [{ label: "Round" }, { label: "Wheat" }] }] }, { replies: ["The round one"] }]) {
    const chat = await board({ reply });
    button(".sortable-card", "Reply")!.click();
    await chatIn(chat);
    expect(get("questions" in reply ? ".qcard" : ".quick-row")).not.toBeNull();
    expect(inBox()).toBe(false);
    root!.unmount();
    root = null;
    document.body.innerHTML = "";
    history.replaceState(null, "", "#/east");
  }
});

test("on a phone, also a wide one, Reply and key A open no keyboard", async () => {
  for (const wide of [false, true]) {
    touch = wide;
    const chat = await board({ width: wide ? 844 : 390 });
    expect(!!get(".phone-nav")).toBe(!wide);
    button(".sortable-card", "Reply")!.click();
    await chatIn(chat);
    expect(inBox()).toBe(false);
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));
    await wait(() => get(".composer.attn-flash"));
    expect(inBox()).toBe(false);
    root!.unmount();
    root = null;
    document.body.innerHTML = "";
    history.replaceState(null, "", "#/east");
  }
  touch = false;
});

test("Answer in the Inbox puts the cursor in the message box, its row doesn't", async () => {
  for (const [how, cursor] of [[".inbox-actions .btn", true], [".inbox-item", false]] as const) {
    const chat = await board();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true, cancelable: true }));
    await wait(() => get(how));
    get(how)!.click();
    await chatIn(chat);
    expect(inBox()).toBe(cursor);
    root!.unmount();
    root = null;
    document.body.innerHTML = "";
    history.replaceState(null, "", "#/east");
  }
});

test("key A goes to the message box itself, not the + beside it", async () => {
  const chat = await board();
  get(".sortable-card .card")!.click();
  await chatIn(chat);
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));
  await wait(() => document.activeElement?.closest(".composer"));
  expect(inBox()).toBe(true);
});
