// A side question in the real ticket chat (happy-dom): the + menu's row, /aside, the label in the box, the words that stay
// when the board refuses, and a side chat's answer put in the ticket's box as a quote.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { Profile, QuickChat, Ticket } from "../../lib/api";
import { until } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class extends EventTarget { close() {} } });
const at = new Date().toISOString();
const side = { id: "side1", title: "What is left?", face: "teammate:pip", side: { ticketId: "t_1", title: "Import", at }, createdAt: at, updatedAt: at, started: true };
const posts: { url: string; body: any }[] = [];
let answer: () => Response | Promise<Response> = () => Response.json(side, { status: 201 });
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  if (init?.method === "POST") {
    posts.push({ url, body: JSON.parse(String(init.body)) });
    return answer();
  }
  if (url.includes("/chats/side1/conversation")) {
    return Response.json({ start: 0, entries: [{ uuid: "q", role: "user", kind: "text", text: "What is left?", at }, { uuid: "a", role: "assistant", kind: "text", text: "Two rows.\n\nBoth violet.", at }] });
  }
  if (url.includes("/chats?")) return Response.json({ chats: [side], next: null });
  return url.match(/\/files|\/outputs|\/commands/) ? Response.json([]) : url.includes("/status") ? Response.json(null)
    : Response.json({ runs: [], files: [], options: [], start: 0, entries: [] });
}) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Chat } = await import("./Chat");
const { quoteIntoTicket, SideChatContext } = await import("./sideChat");
const { QuickChatPane } = await import("../quickchat/QuickChat");
const { save, asideKey, draftKey, loadSaved } = await import("../../lib/drafts");
const { draftText } = await import("./useChatSend");
const root = createRoot(document.body.appendChild(document.createElement("div")));
afterAll(() => {
  act(() => root.unmount());
  return GlobalRegistrator.unregister();
});
const opened: QuickChat[] = [];
const added: [string, string][] = [];
const links = { open: (c: QuickChat) => void opened.push(c), add: (id: string, text: string) => void added.push([id, text]) };
beforeEach(async () => {
  await act(async () => root.render(null));
  localStorage.clear();
  posts.length = opened.length = added.length = 0;
  answer = () => Response.json(side, { status: 201 });
});

const draw = (more: object = {}) => act(async () => {
  const ticket = { id: "t_1", title: "Import", status: "in_progress", sessionId: "s", body: "", running: true, ...more } as unknown as Ticket;
  root.render(createElement(SideChatContext.Provider, { value: links }, createElement(Chat, { slug: "b", ticket, tickets: [ticket], onOpenTicket: () => {}, onError: () => {} })));
});
const box = () => document.querySelector<HTMLTextAreaElement>(".composer textarea")!;
const pill = () => document.querySelector<HTMLButtonElement>(".aside-pill");
const go = () => document.querySelector<HTMLButtonElement>(".chat-composer .go-btn.send")!;
const typed = (text: string) => save(localStorage, draftKey("b", "t_1"), { typed: text });
const row = async () => {
  await act(async () => document.querySelector<HTMLButtonElement>(".chat-composer .more-btn")!.click());
  return [...document.querySelectorAll<HTMLElement>("[role^=menuitem]")].find((b) => b.textContent!.startsWith("Side question"));
};
const turnOn = async () => {
  const item = (await row())!;
  await act(async () => { item.click(); await new Promise((r) => setTimeout(r, 20)); });
};
const press = () => act(async () => { go().click(); await new Promise((r) => setTimeout(r, 10)); });
/** What the browser does when the user types: the box's text changes, then the page hears of it. */
const type = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
  box().dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (name: string) => act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); await new Promise((r) => setTimeout(r, 10)); });

test("the + menu has it only while the run works, and typing replaces the microphone and Stop with Send", async () => {
  await draw({ running: false });
  expect(await row()).toBeUndefined();
  await act(async () => root.render(null));
  await draw();
  const buttons = () => document.querySelectorAll(".chat-composer button").length;
  const before = buttons();
  expect(document.querySelector(".composer-actions .speech-icon + .stop")).toBeTruthy();
  await type("What is left?");
  expect([buttons(), pill()]).toEqual([before - 1, null]);
  await turnOn();
  expect([pill()?.textContent, box().value, go().getAttribute("aria-label") ?? go().title]).toEqual(["Aside", "What is left?", "Ask aside"]);
});

test("/aside and /btw at the start of the box turn it on, also in pasted words; elsewhere they are words", async () => {
  for (const name of ["aside", "btw"]) {
    await draw();
    await type(`/${name} What is left?`);
    expect([!!pill(), box().value, box().placeholder]).toEqual([true, "What is left?", "Ask about this ticket"]);
    await act(async () => root.render(null));
    localStorage.clear();
  }
  await draw();
  await type("see /aside now");
  expect(pill()).toBeNull();
  await draw({ running: false });
  await type("/aside What is left?");
  expect([pill(), box().value]).toEqual([null, "/aside What is left?"]);
});

test("its × and Backspace at the start turn it off and keep the words; it stays with the words when the ticket closes", async () => {
  typed("What is left?");
  await draw();
  await turnOn();
  await act(async () => root.render(null));
  await draw();
  expect(pill()).not.toBeNull();
  await act(async () => pill()!.click());
  expect([pill(), box().value]).toEqual([null, "What is left?"]);
  await turnOn();
  box().setSelectionRange(3, 3);
  await key("Backspace");
  expect(pill()).not.toBeNull();
  box().setSelectionRange(0, 0);
  await key("Backspace");
  expect([pill(), box().value, posts.length]).toEqual([null, "What is left?", 0]);
});

test("Enter asks it aside, once, and the box is the ticket's again", async () => {
  await draw();
  await type("/btw What is left?");
  await key("Enter");
  expect(posts.map((p) => [p.url, p.body.asideOf])).toEqual([["/api/profiles/b/chats", "t_1"]]);
  expect([pill(), box().value, opened.length]).toEqual([null, "", 1]);
});

test("the words and their pictures go to a side chat, not to the ticket", async () => {
  const text = "What is left?\n![image](/api/attachments/0123456789abcdef0123456789abcdef.png)";
  typed(text);
  await draw();
  await turnOn();
  await press();
  expect(posts).toEqual([{ url: "/api/profiles/b/chats", body: { text, asideOf: "t_1", typed: true } }]);
  expect(opened.map((c) => c.id)).toEqual(["side1"]);
  expect(box().value).toBe("");
});

test("a ready reply in the box isn't said to be typed; a changed one is the user's", async () => {
  for (const [draft, mark] of [[{ suggestion: "What is left?" }, { typed: false }], [{ suggestion: "What is left?", edited: true }, { typed: false, own: "What is left?" }]] as const) {
    posts.length = 0;
    save(localStorage, draftKey("b", "t_1"), draft);
    await draw();
    await turnOn();
    await press();
    expect(posts[0]?.body).toEqual({ text: "What is left?", asideOf: "t_1", ...mark });
    await act(async () => root.render(null));
  }
});

test("a waiting message taken back is still the user's own", async () => {
  await draw({ running: false, queued: [{ id: "q1", text: "Use blue", at, state: "held" }] });
  await act(async () => {
    [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Take back")!.click();
    await new Promise((r) => setTimeout(r, 40));
  });
  expect(box().value).toBe("Use blue");
  await draw();
  await turnOn();
  await press();
  expect(posts.at(-1)?.body).toEqual({ text: "Use blue", asideOf: "t_1", typed: true });
});

test("refused: the words are in the box with the reason, until they change", async () => {
  typed("What is left?");
  await draw();
  await turnOn();
  answer = () => Response.json({ error: "Claude is still starting on this ticket. Try again in a moment." }, { status: 409 });
  await press();
  expect(box().value).toBe("What is left?");
  expect(document.querySelector(".composer [role=alert]")?.textContent).toContain("still starting");
  expect(opened).toEqual([]);
  answer = () => Response.json(side, { status: 201 });
  await press();
  expect([box().value, opened.length, document.querySelector(".composer [role=alert]")]).toEqual(["", 1, null]);
});

test("an AI that can't copy its chat while it works: no row on a computer, a greyed one with the reason on a phone, and /aside stays words", async () => {
  await draw({ provider: "grok", conversationProvider: "grok" }); // no AI list here: Grok's capabilities are unknown, so off
  expect(await row()).toBeUndefined(); // a computer's menu leaves out what can't be done
  await type("/aside What is left?");
  expect([pill(), box().value]).toEqual([null, "/aside What is left?"]);
  const width = window.innerWidth;
  await act(async () => { root.render(null); window.happyDOM.setInnerWidth(390); });
  try {
    await draw({ provider: "grok", conversationProvider: "grok" });
    await act(async () => document.querySelector<HTMLButtonElement>(".chat-composer .add-pick")!.click());
    const item = [...document.querySelectorAll<HTMLElement>(".sheet-item")].find((b) => b.textContent!.startsWith("Side question"))!;
    expect(item.textContent).toContain("can't copy its chat while it works");
    await act(async () => item.click());
    expect(pill()).toBeNull();
  } finally {
    await act(async () => { root.render(null); window.happyDOM.setInnerWidth(width); });
  }
});

test("closing the ticket while it is asked loses nothing", async () => {
  for (const fails of [true, false]) {
    typed("What is left?");
    save(localStorage, asideKey("b", "t_1"), true);
    await draw();
    let finish!: (r: Response) => void;
    answer = () => new Promise<Response>((r) => { finish = r; });
    await press();
    expect(go().disabled).toBe(true);
    await act(async () => root.render(null));
    await act(async () => { finish(fails ? Response.json({ error: "offline" }, { status: 500 }) : Response.json(side, { status: 201 })); await new Promise((r) => setTimeout(r, 10)); });
    const kept = loadSaved<any>(localStorage, draftKey("b", "t_1"));
    expect(kept === null ? null : draftText(kept)).toBe(fails ? "What is left?" : null);
  }
});

test("an answer goes under what is typed as a quote, also into a closed ticket's draft, and sends nothing", async () => {
  typed("Please check");
  await draw();
  await act(async () => { quoteIntoTicket("b", "t_1", "Two rows.\n\nBoth violet."); await new Promise((r) => setTimeout(r, 40)); });
  const quoted = "Please check\n\n> Two rows.\n>\n> Both violet.\n\n";
  expect(box().value).toBe(quoted);
  expect(document.activeElement).toBe(box());
  await act(async () => root.render(null));
  quoteIntoTicket("b", "t_1", "More");
  await draw();
  await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
  expect(box().value).toBe(`${quoted}> More\n\n`);
  expect(document.activeElement).toBe(box());
  expect(posts).toEqual([]);
});

test("the side chat says what it is and offers its answers to the ticket", async () => {
  let closed = 0;
  await act(async () => root.render(createElement(SideChatContext.Provider, { value: links }, createElement(QuickChatPane, {
    side: side as unknown as QuickChat, onBack: () => { closed++; },
    profile: { slug: "b" } as Profile, phone: false, ai: "teammate:pip", ais: [{ id: "teammate:pip", name: "Pip", teammate: "pip", kind: "claude" } as any],
    onSwitchAi() {}, onChoose() {}, onOpenTicket() {},
  }))));
  await act(async () => { await until(() => document.querySelector(".reply-actions")); });
  expect(document.querySelector(".qc-side-title")?.textContent).toBe("Side questionThe ticket doesn’t see this");
  expect(localStorage.length).toBe(0); // the face's own window keeps the chat it was on
  expect(document.querySelector(".chat-note")?.textContent).toBe("Knows the ticket's chat up to now. The ticket doesn't see this.");
  expect(box().placeholder).toBe("Ask about this ticket");
  expect(document.querySelector(".qc-empty")).toBeNull();
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".reply-actions .act-btn")].find((b) => b.textContent === "Add to ticket chat")!.click());
  expect(added).toEqual([["t_1", "Two rows.\n\nBoth violet."]]);
  await act(async () => document.querySelector<HTMLButtonElement>(".qc-side-close")!.click());
  expect(closed).toBe(1);
});
