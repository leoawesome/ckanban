// Replies to tap in a quick chat, a refused message's reason above the box, and History with its list first.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until } from "../../lib/pageWait";
import type { Profile } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/sample" });
afterAll(() => GlobalRegistrator.unregister());
let source: any;
let touch = false;
const media = window.matchMedia.bind(window);
window.matchMedia = ((q: string) => q.includes("pointer: coarse") ? { matches: touch, addEventListener() {}, removeEventListener() {} } : media(q)) as typeof window.matchMedia;
Object.assign(globalThis, { EventSource: class { constructor() { source = this; } addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QuickChatPane } = await import("./QuickChat");
const { QUICK_PRESS_MS } = await import("../chat/quickReplyRules");

const at = new Date().toISOString();
const base = { id: "Bravo", title: "Bravo", face: "teammate:pip", updatedAt: at, createdAt: at, started: true };
let chat: any;
let entries: any[];
const posts: any[] = [];
const asked: string[] = [];
let answer: () => Promise<Response>;
globalThis.fetch = (async (u: string, init: RequestInit = {}) => {
  const url = new URL(u, location.href), path = url.pathname;
  if (init.method === "POST") {
    posts.push(JSON.parse(String(init.body)));
    return answer();
  }
  if (path.endsWith("/conversation")) return Response.json({ start: 0, entries });
  if (path.endsWith("/chats")) {
    asked.push(url.search);
    return Response.json({ chats: url.search.includes("q=none") ? [] : [chat], next: url.search.includes("q=") ? null : "older" });
  }
  return Response.json({ available: false });
}) as unknown as typeof fetch;

const user = (text: string) => ({ uuid: text, role: "user", kind: "text", text, at });
const reply = (text: string, more: object = {}) => ({ uuid: text, role: "assistant", kind: "text", text, at, chatFace: "teammate:pip", replies: ["go ahead", "Make it shorter"], ...more });
let root: ReturnType<typeof createRoot>;
async function open(list: any[], more: object = {}) {
  entries = list;
  chat = { ...base, ...more };
  root.render(createElement(QuickChatPane, {
    profile: { slug: "sample" } as Profile, phone: true, ai: "teammate:pip", onSwitchAi() {}, onChoose() {}, onOpenTicket() {},
    ais: ["Pip", "Moss"].map((name) => ({ id: `teammate:${name.toLowerCase()}`, name, teammate: name.toLowerCase(), kind: "claude" })) as any,
  }));
  await until(() => document.querySelector(".chat-log")?.textContent!.includes(list.at(-1).text));
}
const replies = () => [...document.querySelectorAll<HTMLButtonElement>(".quick-reply")];
const words = () => replies().map((b) => b.textContent);
const box = () => document.querySelector<HTMLTextAreaElement>(".composer textarea")!;
const page = () => document.body.textContent!;
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)!.trim() === label)!;
const live = async (e: object) => { source.onmessage({ data: JSON.stringify({ profile: "sample", id: "Bravo", ...e }) }); await settled(); };
beforeEach(() => {
  localStorage.clear();
  posts.length = asked.length = 0;
  answer = async () => Response.json({ ...chat, running: true });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { touch = false; root.unmount(); document.body.innerHTML = ""; });

test("a tap sends the words as they stand, without a question, and leaves the box alone", async () => {
  await open([user("Shall I?"), reply("Ready to go.")]);
  expect(words()).toEqual(["go ahead", "Make it shorter"]);
  replies()[1].click();
  replies()[1]?.click();
  await until(() => posts.length && !replies().length);
  expect(posts.map((p) => [p.text, p.expectedFace, p.typed])).toEqual([["Make it shorter", "teammate:pip", false]]);
  expect(page()).not.toContain("Send this message?");
  expect(box().value).toBe("");
});

test("press and hold puts the words in the box; they go to that teammate without a question", async () => {
  await open([reply("Ready to go.")]);
  replies()[0].dispatchEvent(new Event("pointerdown", { bubbles: true }));
  await settled(QUICK_PRESS_MS + 50);
  replies()[0].click();
  await until(() => box().value === "go ahead");
  expect(posts).toEqual([]);
  button("Send").click();
  await until(() => posts.length);
  expect(posts[0].expectedFace).toBe("teammate:pip");
});

test("under another teammate's answer a tap still asks who gets it", async () => {
  await open([reply("Moss wrote this.", { chatFace: "teammate:moss" })]);
  replies()[0].click();
  await until(() => page().includes("Send this message?"));
  expect(posts).toEqual([]);
  button("Send to Pip").click();
  await until(() => posts.length);
  expect([posts[0].text, posts[0].expectedFace]).toEqual(["go ahead", "teammate:pip"]);
});

test("a refused tap says why above the box, and its buttons are there again", async () => {
  answer = async () => Response.json({ error: "Pip is busy with an update." }, { status: 409 });
  await open([reply("Ready to go.")]);
  replies()[0].click();
  await until(() => document.querySelector(".qc-block")?.textContent!.includes("Pip is busy with an update."));
  expect(words()).toEqual(["go ahead", "Make it shorter"]);
  expect(document.querySelector(".toast")).toBeNull();
  button("Dismiss").click();
  await until(() => !document.querySelector(".qc-block"));
});

test("a tap that gets no answer keeps its words with Retry, under the same id", async () => {
  answer = async () => { throw new TypeError("Failed to fetch"); };
  await open([reply("Ready to go.")]);
  replies()[1].click();
  await until(() => document.querySelector(".recovery")?.textContent!.includes("Make it shorter"));
  expect(words()).toEqual([]);
  answer = async () => Response.json({ ...chat, running: true });
  button("Retry failed message").click();
  await until(() => posts.length === 2);
  expect(posts[1].text).toBe("Make it shorter");
  expect(posts[1].requestId).toBe(posts[0].requestId);
  expect(page()).not.toContain("Send this message?");
});

test("none under an older answer", async () => {
  await open([reply("Ready to go."), user("later")]);
  expect(words()).toEqual([]);
});

test("none once the chat became a ticket", async () => {
  localStorage.setItem("ckanban.chat.sample|teammate:pip", "Bravo");
  await open([reply("Ready to go.")], { ticketId: "t_1" });
  expect(words()).toEqual([]);
});

test("the hidden block never shows while the answer is written, nor before its saved copy is in", async () => {
  await open([reply("Ready to go.")]);
  for (const text of ["Shall I send it?\n<cka", "Shall I send it?\n<ckanban-rep", "Shall I send it?\n<ckanban-replies>[\"go ahe", "Shall I send it?\n<ckanban-replies>[\"go ahead\"]</ckanban-replies>"]) {
    await live({ type: "chat.draft", text, chatFace: "teammate:pip" });
    expect(page()).toContain("Shall I send it?");
    expect(page()).not.toContain("<cka");
    expect(page()).not.toContain("go ahe");
  }
  await live({ type: "chat.draft", text: "", final: "Shall I send it?\n<ckanban-replies>[\"go ahead\"]</ckanban-replies>", chatFace: "teammate:pip" });
  expect(page()).toContain("Shall I send it?");
  expect(page()).not.toContain("ckanban-rep");
});

test("a refused typed message: the reason above the box, the words back in it", async () => {
  answer = async () => Response.json({ error: "The board is full." }, { status: 429 });
  await open([reply("Hello.", { replies: undefined })]);
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), "My words");
  box().dispatchEvent(new Event("input", { bubbles: true }));
  await settled();
  button("Send").click();
  await until(() => document.querySelector(".qc-block")?.textContent!.includes("The board is full."));
  expect(box().value).toBe("My words");
  expect(document.querySelector(".toast")).toBeNull();
});

test("History: the list first, the other list as a link under it, also when a search finds nothing", async () => {
  await open([reply("Hello.")]);
  button("History").click();
  const parts = () => [...document.querySelectorAll(".qc-sheet-body > *")].map((e) => e.matches("input") ? "search" : e.matches(".qc-row") ? "chat" : e.textContent);
  await until(() => parts().includes("chat"));
  expect(parts()).toEqual(["search", "chat", "Older chats", "Chats without a teammate"]);
  button("Chats without a teammate").click();
  await until(() => parts().at(-1) === "Chats with Pip" && !parts().includes("Loading…"));
  button("Chats with Pip").click();
  const search = document.querySelector<HTMLInputElement>(".qc-sheet-body input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "none");
  search.dispatchEvent(new Event("input", { bubbles: true }));
  await until(() => parts().includes("No chats found."));
  expect(parts()).toEqual(["search", "No chats found.", "Chats without a teammate"]);
});

test("on a touch screen Send, Retry and Dismiss leave the keyboard closed; a computer keeps the cursor", async () => {
  for (const phone of [true, false]) {
    touch = phone;
    localStorage.clear();
    posts.length = 0;
    await open([reply("Hello.", { replies: undefined })]);
    /** Whether the cursor is in the box once the press is over. A tap on a touch screen doesn't take it out of the box; on a
     *  computer the button has it, and once that goes or turns grey nothing has. */
    const press = async (label: string, over: () => unknown) => {
      if (label === "Send") box().focus();
      if (!phone) button(label).focus();
      button(label).click();
      if (document.activeElement?.matches("button")) (document.activeElement as HTMLElement).blur();
      await until(over);
      await settled(20);
      return document.activeElement === box();
    };
    const type = async (words: string) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), words);
      box().dispatchEvent(new Event("input", { bubbles: true }));
      await settled();
    };
    const lost = () => document.querySelector(".recovery");
    const got: boolean[] = [];
    answer = async () => { throw new TypeError("Failed to fetch"); };
    await type("One");
    got.push(await press("Send", lost));
    answer = async () => Response.json({ ...chat, running: false });
    got.push(await press("Retry failed message", () => posts.length === 2 && !lost()));
    await type("Two");
    got.push(await press("Send", () => posts.length === 3));
    answer = async () => { throw new TypeError("Failed to fetch"); };
    await type("Three");
    await press("Send", lost);
    got.push(await press("Dismiss", () => !lost()));
    expect([phone, got]).toEqual([phone, Array(4).fill(!phone)]);
  }
});
