// Ask aside in the real ticket chat (happy-dom): the button beside Send, the words that stay when the board refuses, and
// a side chat's answer put in the ticket's box as a quote.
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
  return url.match(/\/files|\/outputs/) ? Response.json([]) : url.includes("/status") ? Response.json(null)
    : Response.json({ runs: [], files: [], options: [], start: 0, entries: [] });
}) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Chat } = await import("./Chat");
const { quoteIntoTicket, SideChatContext } = await import("./sideChat");
const { QuickChatPane } = await import("../quickchat/QuickChat");
const { save, draftKey, loadSaved } = await import("../../lib/drafts");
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
const button = () => document.querySelector<HTMLButtonElement>(".ask-aside");
const typed = (text: string) => save(localStorage, draftKey("b", "t_1"), { typed: text });
const press = () => act(async () => { button()!.click(); await new Promise((r) => setTimeout(r, 10)); });

test("it shows only while the run works and the box has text", async () => {
  await draw();
  expect(button()).toBeNull();
  await act(async () => root.render(null));
  typed("What is left?");
  await draw({ running: false });
  expect(button()).toBeNull();
  await draw();
  expect(button()?.textContent).toBe("Ask aside");
});

test("the words and their pictures go to a side chat, not to the ticket", async () => {
  const text = "What is left?\n![image](/api/attachments/0123456789abcdef0123456789abcdef.png)";
  typed(text);
  await draw();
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
  await press();
  expect(posts.at(-1)?.body).toEqual({ text: "Use blue", asideOf: "t_1", typed: true });
});

test("refused: the words are in the box with the reason, until they change", async () => {
  typed("What is left?");
  await draw();
  answer = () => Response.json({ error: "Claude is still starting on this ticket. Try again in a moment." }, { status: 409 });
  await press();
  expect(box().value).toBe("What is left?");
  expect(document.querySelector(".composer [role=alert]")?.textContent).toContain("still starting");
  expect(opened).toEqual([]);
  answer = () => Response.json(side, { status: 201 });
  await press();
  expect([box().value, opened.length, document.querySelector(".composer [role=alert]")]).toEqual(["", 1, null]);
});

test("an AI that can't copy its chat while it works: greyed, a press says why and asks nothing", async () => {
  typed("What is left?");
  await draw({ provider: "grok", conversationProvider: "grok" }); // no AI list here: Grok's capabilities are unknown, so off
  expect(button()?.getAttribute("aria-disabled")).toBe("true");
  await press();
  expect(document.querySelector(".composer [role=alert]")?.textContent).toContain("can't copy its chat while it works");
  expect([posts.length, box().value]).toEqual([0, "What is left?"]);
});

test("closing the ticket while it is asked loses nothing", async () => {
  for (const fails of [true, false]) {
    typed("What is left?");
    await draw();
    let finish!: (r: Response) => void;
    answer = () => new Promise<Response>((r) => { finish = r; });
    await press();
    expect(button()?.disabled).toBe(true);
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
  await act(async () => root.render(createElement(SideChatContext.Provider, { value: links }, createElement(QuickChatPane, {
    profile: { slug: "b" } as Profile, phone: false, ai: "teammate:pip", ais: [{ id: "teammate:pip", name: "Pip", teammate: "pip", kind: "claude" } as any],
    onSwitchAi() {}, onChoose() {}, onOpenTicket() {},
  }))));
  await act(async () => { await until(() => document.querySelector(".reply-actions")); });
  expect(document.querySelector(".qc-title-btn")?.textContent).toBe("Side questionImport");
  expect(document.querySelector(".chat-note")?.textContent).toBe("Knows the ticket's chat up to now. The ticket doesn't see this.");
  expect(box().placeholder).toBe("Ask about this ticket");
  expect(document.querySelector(".qc-empty")).toBeNull();
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".reply-actions .act-btn")].find((b) => b.textContent === "Add to ticket chat")!.click());
  expect(added).toEqual([["t_1", "Two rows.\n\nBoth violet."]]);
});
