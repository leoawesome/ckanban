// A teammate's home chat (the Chat page) arrives on the home board's live events too: the faces and the floating window
// speak only for the floating chats.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until } from "../../lib/pageWait";
import type { Profile } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/shop" });
afterAll(() => GlobalRegistrator.unregister());
let source: any;
Object.assign(globalThis, { EventSource: class { constructor() { source = this; } addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QuickChatPane } = await import("./QuickChat");
const { useReplyDots } = await import("./useFloatingAis");

const FACE = "teammate:pip";
const old = "2026-12-27T08:00:00.000Z", now = "2026-12-27T09:00:00.000Z";
const floating = { id: "Alpha", title: "Alpha", face: FACE, createdAt: old, updatedAt: old, started: true, running: false };
const home = { id: "homepip", botId: "pip", title: "Pip", face: FACE, createdAt: old, updatedAt: now, started: true, running: false };
let listed: object[];
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  localStorage.clear();
  listed = [floating];
  globalThis.fetch = (async (url: string) => Response.json(url.split("?")[0]!.endsWith("/chats") ? { chats: listed, next: null } : { entries: [], start: 0 })) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });

const event = async (e: object) => { source.onmessage({ data: JSON.stringify({ profile: "shop", ...e }) }); await settled(); };
const chat = (c: typeof floating, running: boolean) => event({ type: "chat.updated", id: c.id, chat: { ...c, running } });

function Faces() {
  const { fresh, thinking } = useReplyDots("shop", null);
  return createElement("p", null, `new: ${[...fresh]} thinking: ${[...thinking]}`);
}
const faces = () => document.querySelector("p")!.textContent;

test("a reply on the Chat page gives the teammate's face neither a typing bubble nor a new reply; a floating one gives both", async () => {
  root.render(createElement(Faces));
  await until(() => document.querySelector("p"));
  await settled();
  await chat(home, true);
  expect(faces()).toBe("new:  thinking: ");
  await event({ type: "chat.activity", id: home.id, activity: "Reading" });
  expect(faces()).toBe("new:  thinking: ");
  await chat(home, false);
  expect(faces()).toBe("new:  thinking: ");
  await chat(floating, true);
  expect(faces()).toBe(`new:  thinking: ${FACE}`);
  // The home chat's end beside it doesn't end the floating one's bubble.
  await chat(home, true);
  await chat(home, false);
  expect(faces()).toBe(`new:  thinking: ${FACE}`);
  await chat(floating, false);
  expect(faces()).toBe(`new: ${FACE} thinking: `);
});

const title = () => document.querySelector(".qc-title")?.textContent;
const pane = () => root.render(createElement(QuickChatPane, {
  profile: { slug: "shop" } as Profile, phone: true, ai: FACE, ais: [{ id: FACE, name: "Pip", teammate: "pip", kind: "claude" } as any],
  onSwitchAi() {}, onChoose() {}, onOpenTicket() {},
}));

test("with nothing picked, a reply on the Chat page doesn't change what the floating window shows", async () => {
  pane();
  await until(() => title() === "Alpha");
  await chat(home, true);
  await chat(home, false);
  expect(title()).toBe("Alpha");
  // A newer floating chat still takes its place.
  await chat({ ...floating, id: "Beta", title: "Beta", updatedAt: now }, false);
  expect(title()).toBe("Beta");
});

test("an empty floating window stays empty when the teammate replies on the Chat page", async () => {
  listed = [];
  pane();
  await until(() => title() === "New chat");
  await chat(home, true);
  await chat(home, false);
  expect(title()).toBe("New chat");
});
