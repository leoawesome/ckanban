// The user's side of a shared ticket: people's messages with their buttons, the question before Done, the link's copy.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Call = { method: string; url: string; body?: any };
let calls: Call[] = [];
let answer: (c: Call) => Response = () => Response.json({});
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
  const c = { method: init.method ?? "GET", url: String(url), body: init.body ? JSON.parse(String(init.body)) : undefined };
  calls.push(c);
  return answer(c);
}) as unknown as typeof fetch;
class Stream { static last: Stream; onmessage: any; onopen: any; onerror: any; readyState = 1; constructor() { Stream.last = this; } close() {} addEventListener() {} removeEventListener() {} }
const realStream = (globalThis as any).EventSource;
(globalThis as any).EventSource = Stream;
afterAll(async () => { fresh(); globalThis.fetch = realFetch; (globalThis as any).EventSource = realStream; await GlobalRegistrator.unregister(); });

/** This file's own copy of the page's code: the live connection is one per page, and other test files have theirs. */
const fresh = () => { for (const k of Object.keys(require.cache)) if (k.includes("/web/src/")) delete require.cache[k]; };
fresh();
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api, copyLater } = await import("../../lib/api");
const store = await import("./store");
const { OwnerMessage } = await import("./PersonMessage");
const { ShareWindows } = await import("./ShareWindows");
const { WaitingLines } = await import("./CardShare");
const { KeysBox } = await import("../connections/KeysBox");
const { TicketMenu } = await import("../ticket/TicketMenu");
type ShareMessage = import("../../lib/api").ShareMessage;

let stop: (() => void)[] = [];
beforeEach(() => { calls = []; answer = () => Response.json({}); localStorage.clear(); });
afterEach(() => { stop.splice(0).forEach((f) => f()); document.body.innerHTML = ""; });
async function render(el: React.ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(el));
  stop.push(() => act(() => root.unmount()));
  return host;
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(name));
const press = async (name: string) => { const b = button(name); if (!b) throw new Error(`no ${name}`); await act(async () => b.click()); await settle(); };

const m = (more: Partial<ShareMessage> = {}): ShareMessage => ({ id: "m1", at: new Date().toISOString(), version: 3, from: "p1", name: "Maya", color: 0, text: "Use **blue** <button>x</button>", files: ["https://evil.example/a.png"], to: "ai", state: "waiting", ...more });
const did: any[] = [];
const actions = { busy: false, send: async (...a: any[]) => { did.push(["send", ...a]); return true; }, skip: async (id: string) => { did.push(["skip", id]); return null; }, undo: async (id: string) => { did.push(["undo", id]); return null; } };
const message = (x: ShareMessage) => render(createElement(OwnerMessage, { m: x, ai: "@pip", actions: actions as any }));

test("a waiting message is plain text with Send, Edit and Skip; what Edit changed goes out with it", async () => {
  did.length = 0;
  const host = await message(m({ id: "edit" }));
  expect(host.querySelector(".person-text")!.textContent).toBe("Use **blue** <button>x</button>");
  expect(host.querySelectorAll(".peer-bubble button, .peer-bubble img, .peer-bubble strong")).toHaveLength(0);
  expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Send to @pip", "Edit", "Skip"]);
  await press("Skip");
  await press("Edit");
  const box = host.querySelector("textarea")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Use blue"); box.dispatchEvent(new Event("input", { bubbles: true })); });
  await press("Send to @pip");
  expect(did.map((d) => [d[0], d[0] === "send" ? d[3] : d[1]])).toEqual([["skip", "edit"], ["send", "Use blue"]]);
});

test("after Send there is Undo while it counts, then none; a skipped one can still go", async () => {
  expect([...(await message(m({ state: "counting" }))).querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Undo"]);
  expect((await message(m({ state: "sent" }))).querySelector("button")).toBeNull();
  expect([...(await message(m({ state: "skipped" }))).querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Send after all"]);
  for (const state of ["waiting", "skipped"] as const) {
    const late = await render(createElement(OwnerMessage, { m: m({ state }), ai: "@pip", actions: null }));
    expect([late.querySelector("button"), late.textContent!.includes("Not sent to @pip")]).toEqual([null, true]);
  }
  const direct = await message(m({ state: "direct", to: "owner" }));
  expect(direct.querySelector("button")).toBeNull();
  expect(direct.textContent).toContain("only for you");
});

test("a message being checked can still be sent, edited or skipped; a risky one says why", async () => {
  const all = ["Send to @pip", "Edit", "Skip"];
  const host = await message(m({ id: "c1", check: { state: "checking" } }));
  expect(host.textContent).toContain("Checking the message");
  expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(all);
  const risky = await message(m({ id: "c2", check: { state: "ask", why: "it asks to delete <b>orders</b>" } }));
  expect(risky.querySelector(".person-acts")!.textContent).toBe("Waits for you: it asks to delete <b>orders</b>");
  expect([...risky.querySelectorAll("button")].map((b) => b.textContent)).toEqual(all);
  const fine = await message(m({ id: "c3", state: "counting", check: { state: "fine" } }));
  expect(fine.textContent).toContain("Checked and sent to @pip");
  expect([...fine.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Undo"]);
  expect((await message(m({ id: "c4", state: "sent" }))).textContent).toContain("You sent it to @pip");
  const card = await render(createElement(WaitingLines, { waiting: [m({ files: [], check: { state: "ask", why: "it asks to pay" } })] }));
  expect(card.textContent).toContain("Waits for you: it asks to pay");
});

test("a message that changes a decision asks about just that; Yes sends it, Keep mine skips it", async () => {
  did.length = 0;
  const x = m({ id: "c9", files: [], text: "All seven", check: { state: "ask", why: "it changes what you decided", decided: "No usage numbers", wants: "All seven scenes" } });
  const host = await message(x);
  expect(host.querySelector(".change-ask [role=status]")!.textContent).toBe("Change what you decided?You decidedNo usage numbersMaya wantsAll seven scenes");
  expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Yes, change it", "Edit", "Keep mine"]);
  expect(host.textContent).not.toContain("Waits for you");
  await press("Yes, change it");
  await press("Keep mine");
  expect(did.map((d) => d[0])).toEqual(["send", "skip"]);
  const card = await render(createElement(WaitingLines, { waiting: [x] }));
  expect(card.textContent).toContain("You decidedNo usage numbersMaya wantsAll seven scenes");
});

test("a check that ends while the user changes the message takes it back", async () => {
  did.length = 0;
  let show!: (x: ShareMessage) => void;
  const { useState } = await import("react");
  const Live = () => { const [x, set] = useState(m({ id: "c5", check: { state: "checking" } })); show = set; return createElement(OwnerMessage, { m: x, ai: "@pip", actions: actions as any }); };
  await render(createElement(Live));
  await press("Edit");
  await act(async () => show(m({ id: "c5", version: 4, state: "counting", check: { state: "fine" } })));
  expect(did).toEqual([["undo", "c5"]]);
  await act(async () => show(m({ id: "c5", version: 5 })));
  expect(document.querySelector("textarea")).not.toBeNull();
});

test("a key a colleague added is named, asked about once and then removed", async () => {
  const box = (more = {}) => createElement(KeysBox, { slug: "b", ticketId: "t1", uuid: "k1", onError: () => {}, ask: { keys: [{ envName: "PAY_KEY", label: "Pay" }], reason: "", replace: false },
    answered: { saved: ["PAY_KEY"], at: new Date().toISOString(), by: { id: "p1", name: "Maya" }, ...more } });
  const host = await render(box());
  expect(host.textContent).toContain("Maya added PAY_KEY. It is saved on this Mac and");
  await press("Remove this key");
  expect(calls).toHaveLength(0);
  await press("Remove");
  expect(calls).toHaveLength(0);
  await act(async () => document.querySelector<HTMLElement>("[role=alertdialog] .btn.danger")!.click());
  await settle();
  expect(calls).toMatchObject([{ method: "DELETE", url: "/api/profiles/b/tickets/t1/key-cards/k1" }]);
  expect(document.querySelector("[role=alertdialog]")).toBeNull();
  const gone = await render(box({ removed: new Date().toISOString() }));
  expect([gone.textContent!.includes("Removed"), gone.querySelector("button")]).toEqual([true, null]);
  // A key the user changed since stays, and the line says so.
  const some = await render(box({ saved: ["PAY_KEY", "MAP_KEY"], kept: ["MAP_KEY"], removed: new Date().toISOString() }));
  expect(some.textContent).toContain("Maya added PAY_KEY, MAP_KEY. MAP_KEY stayed: it was changed since.");
  const none = await render(box({ kept: ["PAY_KEY"], removed: new Date().toISOString() }));
  expect(none.textContent).toContain("PAY_KEY stayed: it was changed since.");
  expect(none.textContent).not.toContain("Removed");
});

const SHARE = { id: "s1", profile: "b", profileName: "B", ticketId: "t1", title: "Cart", ai: "pip", since: new Date().toISOString(), ask: true, quiet: false, lastVisitAt: null, joins: [], waiting: [],
  people: [{ id: "p1", name: "Maya", color: 0, since: new Date().toISOString(), here: true, lastAt: null }] };
function App() { store.useSharesSync(); return createElement(ShareWindows); }
async function board(share: object | null) {
  answer = (c) => (c.url === "/api/shares" ? Response.json({ shares: share ? [share] : [], address: { state: "open", hostname: "x" }, ownerName: "Leo" }) : Response.json({ id: "t1", status: "done" }));
  await render(createElement(App));
  await settle();
  calls = [];
}
const patches = () => calls.filter((c) => c.method === "PATCH").length;

test("Done asks first while someone is in the ticket, on any way there", async () => {
  await board(SHARE);
  let failed: any, no!: Promise<unknown>, may!: Promise<boolean>;
  await act(async () => { no = api.updateTicket("b", "t1", { status: "done" }).catch((e) => { failed = e; }); });
  await settle();
  expect(document.body.textContent).toContain("Maya loses access and the link stops working");
  expect(patches()).toBe(0);
  await press("Not yet");
  await no;
  expect(failed).toBeTruthy();
  expect(patches()).toBe(0);
  // Yes, on a page that shows Done at once: one question, one save.
  await act(async () => { may = store.maySetDone("b", "t1"); });
  await settle();
  await press("Mark done");
  expect(await may).toBe(true);
  await act(async () => { await api.updateTicket("b", "t1", { status: "done" }); });
  expect(patches()).toBe(1);
});

const noop = () => {};
/** The ticket's ⋯, opened: each row's name and value, and whether a line follows the first. */
async function menu(ticket: object, more: object = { shareAs: "@pip" }) {
  const host = await render(createElement(TicketMenu, { slug: "b", ticket: { id: "t1", status: "review", ...ticket }, working: false, live: false, onBranch: noop, onCheckPr: noop, onDelete: noop, ...more } as any));
  await act(async () => host.querySelector<HTMLButtonElement>(".more-btn")!.click());
  return {
    rows: [...host.querySelectorAll(".menu-item")].map((r) => [r.querySelector(".menu-label")!.textContent, r.querySelector(".menu-value")?.textContent ?? null]),
    line: host.querySelectorAll(".ticket-menu > *")[1]?.className === "menu-sep",
    first: host.querySelector<HTMLButtonElement>(".menu-item")!,
  };
}

test("a phone's ⋯ starts with Share, which opens the share window; a computer's has no such row", async () => {
  await board(null);
  const { rows, line, first } = await menu({});
  expect([rows[0], line]).toEqual([["Share", null], true]);
  await act(async () => first.click());
  await settle();
  expect(document.querySelector("[role=dialog]")).not.toBeNull();
  expect((await menu({}, {})).rows[0]).toEqual(["Copy ID", null]);
});

test("while shared the row says Sharing with who is in, or Link, and opens the people", async () => {
  await board({ ...SHARE, people: [SHARE.people[0], { ...SHARE.people[0], id: "p2", name: "Tom" }] });
  const { rows, line, first } = await menu({});
  expect([rows[0], line]).toEqual([["Sharing", "Maya and Tom"], true]);
  await act(async () => first.click());
  await settle();
  expect(document.querySelector("[role=dialog]")!.textContent).toContain("Tom");
  stop.splice(0).forEach((f) => f());
  await board({ ...SHARE, people: [] });
  expect((await menu({})).rows[0]).toEqual(["Sharing", "Link"]);
  // A Done ticket that is still shared keeps it.
  expect((await menu({ status: "done" })).rows[0]).toEqual(["Sharing", "Link"]);
});

test("no Share row on a task, or on a Done ticket that isn't shared", async () => {
  await board(null);
  expect((await menu({ tool: { main: "t0" } })).rows[0]).toEqual(["Copy ID", null]);
  expect((await menu({ status: "done" })).rows[0]).toEqual(["Copy ID", null]);
});

test("nothing is asked for another change, another ticket, or a ticket that isn't shared", async () => {
  await board(SHARE);
  await act(async () => { await api.updateTicket("b", "t1", { title: "x" }); await api.updateTicket("b", "t2", { status: "done" }); });
  expect(patches()).toBe(2);
  expect(await store.maySetDone("b", "t2")).toBe(true);
  expect(document.querySelector("[role=dialog], [role=alertdialog]")).toBeNull();
});

test("a board from before sharing shows nothing about it", async () => {
  answer = () => Response.json({ error: "not found" }, { status: 404 });
  await render(createElement(App));
  await settle();
  expect(store.sharesNow().known).toBe(false);
});

test("the link stays in the browser that made it, until its share ends", async () => {
  await act(async () => { store.keepLink("s1", "https://x/t/s1#abc"); store.keepLink("old", "https://x/t/old#abc"); });
  await board(SHARE);
  expect([store.linkOf("s1"), store.linkOf("old")]).toEqual(["https://x/t/s1#abc", null]);
});

test("one press copies a link that comes later: the clipboard is asked at once, before the answer", async () => {
  const wrote: any[] = [];
  const g = globalThis as any, had = g.ClipboardItem, clip = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  g.ClipboardItem = class { constructor(public parts: Record<string, Promise<Blob>>) {} };
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write: async (items: any[]) => { wrote.push(items[0]); await items[0].parts["text/plain"]; } } });
  try {
    let give!: (s: string) => void;
    const done = copyLater(new Promise<string>((r) => { give = r; }));
    expect(wrote).toHaveLength(1);
    give("https://x/t/s1#abc");
    expect(await done).toBe(true);
    expect(await (await wrote[0].parts["text/plain"]).text()).toBe("https://x/t/s1#abc");
  } finally {
    g.ClipboardItem = had;
    if (clip) Object.defineProperty(navigator, "clipboard", clip); else delete (navigator as any).clipboard;
  }
});

test("your name for the first share shows in its window: the board's event brings it", async () => {
  await board(null);
  answer = () => Response.json({ shares: [], address: { state: "ready", hostname: "x" }, ownerName: null });
  await act(async () => Stream.last.onmessage({ data: JSON.stringify({ type: "shares.updated", shares: [{ ...SHARE, people: [] }], address: { state: "open", hostname: "x" }, ownerName: "Leonie" }) }));
  await act(async () => store.openShareWindow({ kind: "people", slug: "b", ticketId: "t1" }));
  expect(document.querySelector(".who b")!.textContent).toBe("Leonie");
});

test("somebody who asks to come in while the link's window is open can be let in there", async () => {
  await board({ ...SHARE, people: [], joins: [{ id: "p9", name: "Tom", at: new Date().toISOString() }] });
  await act(async () => store.openShareWindow({ kind: "people", slug: "b", ticketId: "t1" }));
  const row = [...document.querySelectorAll(".sh-people li")].find((l) => l.textContent!.includes("Tom"))!;
  expect(row.textContent).toContain("Wants to join");
  expect(document.body.textContent).not.toContain("Nobody else yet");
  calls = [];
  answer = () => Response.json({ error: "this person isn't asking any more" }, { status: 404 });
  await press("Let in");
  expect(calls).toMatchObject([{ method: "POST", url: "/api/profiles/b/tickets/t1/share/joins/p9", body: { answer: "let-in", name: "Tom" } }]);
  expect(document.querySelector("[role=alert]")!.textContent).toBe("This person isn't asking any more.");
});

test("a name that changed before Let in shows, and nobody is let in", async () => {
  const at = new Date().toISOString(), asks = (name: string) => ({ ...SHARE, people: [], joins: [{ id: "p9", name, at }] });
  await board(asks("Tom"));
  await act(async () => store.openShareWindow({ kind: "people", slug: "b", ticketId: "t1" }));
  answer = () => Response.json({ error: 'they changed their name to "Eve". Look again before you let them in', name: "Eve", share: asks("Eve") }, { status: 409 });
  await press("Let in");
  expect(document.querySelector("[role=alert]")!.textContent).toBe('They changed their name to "Eve". Look again before you let them in.');
  expect([...document.querySelectorAll(".sh-people .who b")].map((x) => x.textContent)).toEqual(["Leo", "Eve"]);
});

test("Send without asking me is a switch for each person, off at first", async () => {
  const tom = { ...SHARE.people[0], id: "p2", name: "Tom" };
  const two = (auto: boolean) => ({ ...SHARE, people: [{ ...SHARE.people[0], auto }, tom], waiting: [m({ check: { state: "checking" } })] });
  await board(two(false));
  expect(store.shareOf("b", "t1")!.waiting).toHaveLength(0);
  await act(async () => store.openShareWindow({ kind: "people", slug: "b", ticketId: "t1" }));
  const first = () => document.querySelector<HTMLInputElement>(".sh-person [role=switch]")!;
  expect(first().checked).toBe(false);
  expect(document.body.textContent).toContain("You send each of Tom's messages yourself.");
  answer = () => Response.json({ share: two(true) });
  await act(async () => first().click());
  await settle();
  expect(calls).toMatchObject([{ method: "PATCH", url: "/api/profiles/b/tickets/t1/share/people/p1", body: { auto: true } }]);
  expect(first().checked).toBe(true);
  expect(document.body.textContent).toContain("directly. Only risky messages, and changes to what you decided, wait for you.");
});

test("Remove says that newcomers have to ask from now on, before and after the tap", async () => {
  await board({ ...SHARE, ask: false });
  await act(async () => store.openShareWindow({ kind: "people", slug: "b", ticketId: "t1" }));
  expect(document.body.textContent).toContain("If you remove someone, the board starts asking you");
  answer = () => Response.json({ share: { ...SHARE, ask: true, people: [] } });
  await press("Remove");
  expect(document.querySelector<HTMLInputElement>("[role=switch]")!.checked).toBe(true);
  expect(document.body.textContent).not.toContain("If you remove someone");
});
