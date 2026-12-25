// Comments on a page in a sealed frame, in a browser-like page (happy-dom): what the board does with the frame's messages,
// what is kept and when it is cleared; and the picking script on its own. Where things stand needs a real browser.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
let small = false;
window.matchMedia = ((q: string) => ({ get matches() { return small && q.includes("max-width"); }, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
let answer: () => Response | Promise<Response> = () => Response.json({});
const posts: { url: string; text: string; requestId: string }[] = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (init?.method === "POST") {
    posts.push({ url: String(url), ...JSON.parse(String(init.body)) });
    return answer();
  }
  return Response.json({});
}) as unknown as typeof fetch;

const { act, createElement, Fragment } = await import("react");
const { createRoot } = await import("react-dom/client");
const { CommentBar, CommentSwitch, useFileComments } = await import("./MockComments");
const { commentsInFrame } = await import("./mockFrame");
const { CK, KINDS, mockKey } = await import("./mockParts");
const { changeComments } = await import("./commentStore");
const { Toaster, dismissToast } = await import("../../components/toast");

const FILE = "/out/a.html", KEY = mockKey("red", "t_1", FILE);
let sentToFrame: Record<string, any>[] = [];
function View() {
  const c = useFileComments({ slug: "red", chatId: "t_1", file: FILE, html: "<p>Hi</p>" });
  return createElement(Fragment, null, createElement(CommentSwitch, { c }), createElement("iframe", { ref: c.frame, sandbox: "allow-scripts", srcDoc: "<p>Hi</p>" }), createElement(CommentBar, { c }), c.editor, createElement(Toaster));
}
let root: ReturnType<typeof createRoot>;
const q = <T extends HTMLElement>(s: string) => document.querySelector<T>(s);
const say = (data: unknown, source: unknown = q<HTMLIFrameElement>("iframe")!.contentWindow) => act(async () => {
  const e = new Event("message");
  Object.assign(e, { data });
  Object.defineProperty(e, "source", { value: source });
  window.dispatchEvent(e);
});
const click = (el: HTMLElement | null) => act(async () => { el!.click(); });
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label) ?? null;
const type = (text: string) => act(async () => {
  const el = q<HTMLTextAreaElement>(".mc-note")!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const rect = { x: 0, y: 0, w: 10, h: 10 };
const pick = (words: string) => say({ ck: CK, type: "pick", rect, part: { kind: "button", words, near: "", selector: `#${words}`, key: `button|${words}|` } });
const add = async (words: string, note: string) => { await pick(words); await type(note); await click(button("Add comment")); };
const cards = () => [...document.querySelectorAll(".mc-open")].map((e) => e.textContent);
async function open() {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(View)));
  const w = q<HTMLIFrameElement>("iframe")!.contentWindow!;
  sentToFrame = [];
  w.postMessage = ((m: Record<string, unknown>) => { sentToFrame.push(m); }) as typeof w.postMessage;
  await say({ ck: CK, type: "ready" });
}
const close = () => { act(() => root.unmount()); document.body.replaceChildren(); };
/** Undo in the message that says it, and the other messages gone. */
const toasts = () => [...document.querySelectorAll<HTMLElement>(".toast:not(.leaving)")];
const clearToasts = () => act(async () => { for (const t of toasts()) dismissToast(Number(t.dataset.id)); });
const undo = (at = -1) => click(toasts().at(at)!.querySelector(".toast-action"));
const remove = (n: number) => click(q(`[aria-label='Delete comment ${n}']`));
const escape = () => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
beforeEach(async () => {
  small = false;
  changeComments(KEY, () => []);
  posts.length = 0;
  answer = () => Response.json({});
  await open();
});
afterEach(async () => { await clearToasts(); close(); });

test("three comments go out as one message to the ticket's chat, and only then leave", async () => {
  await click(button("Comment"));
  expect(sentToFrame.at(-1)).toMatchObject({ type: "show", on: true, list: [], at: null });
  await pick("Pay");
  expect(sentToFrame.at(-1)).toMatchObject({ at: "new" });
  await type("Green");
  await click(button("Add comment"));
  await add("Title", "Shorter");
  await add("Card", "Bigger");
  expect(cards()).toEqual(["1. GreenButton: Pay", "2. ShorterButton: Title", "3. BiggerButton: Card"]);
  // The page never gets to read what was written.
  expect(JSON.stringify(sentToFrame)).not.toContain("Shorter");
  // Closed and opened again: still there.
  close();
  await open();
  expect(cards()).toHaveLength(3);
  answer = () => new Response(JSON.stringify({ error: "busy" }), { status: 500 });
  await click(button("Send 3 comments"));
  expect(cards()).toHaveLength(3);
  expect(localStorage.getItem(KEY)).toContain("Shorter");
  answer = () => Response.json({});
  await click(button("Send 3 comments"));
  expect(cards()).toEqual([]);
  expect(localStorage.getItem(KEY)).toBeNull();
  expect(posts).toHaveLength(2);
  expect(posts[1].requestId).toBe(posts[0].requestId); // the board takes a message tried again once
  expect(posts[1].url).toContain("/t_1/chat");
  expect(posts[1].text).toContain("`/out/a.html` (3 comments)");
  expect(posts[1].text).toContain("2. Button `Title`, selector `#Title`\n   Shorter");
});

test("a send that works takes its own earlier \"Comments not sent\" away", async () => {
  await click(button("Comment"));
  await add("Order", "Bigger");
  answer = () => Response.json({ error: "busy" }, { status: 500 });
  await click(button("Send 1 comment"));
  const said = () => toasts().map((t) => t.querySelector(".toast-text")!.textContent);
  expect(said()).toEqual(["Comments not sent: busy"]);
  answer = () => Response.json({});
  await click(button("Send 1 comment"));
  expect(said()).toEqual(["1 comment sent to the chat"]);
  // Messages fading out still count for the three that fit: the next test starts without them.
  await clearToasts();
  await act(() => Bun.sleep(150));
});

test("a send whose view closed still clears its comments, and two taps send once", async () => {
  await add("Pay", "Green");
  let done = (_: Response) => {};
  answer = () => new Promise<Response>((r) => { done = r; });
  const send = button("Send 1 comment")!;
  await act(async () => { send.click(); send.click(); });
  expect(posts).toHaveLength(1);
  close();
  await act(async () => { done(Response.json({})); await Bun.sleep(5); });
  await open();
  expect(cards()).toEqual([]);
});

test("closed and opened again in the middle of a send, or after its answer was lost: the board still takes it once", async () => {
  await add("Pay", "Green");
  let lose = () => {};
  answer = () => new Promise<Response>((_, no) => { lose = () => no(new TypeError("Failed to fetch")); });
  await click(button("Send 1 comment"));
  close();
  await open();
  expect(button("Sending…")!.disabled).toBe(true);
  await act(async () => { lose(); await Bun.sleep(5); });
  expect(posts).toHaveLength(1);
  close();
  await open();
  answer = () => Response.json({});
  await click(button("Send 1 comment"));
  expect(posts.map((p) => p.requestId)).toEqual([posts[0].requestId, posts[0].requestId]);
  expect(cards()).toEqual([]);
  // The same words later are a new message.
  await add("Pay", "Green");
  await click(button("Send 1 comment"));
  expect(posts[2].requestId).not.toBe(posts[0].requestId);
  expect(Object.keys(localStorage).filter((k) => k.startsWith("ckanban.mockup."))).toEqual([]);
});

test("words changed while a send is on its way are kept", async () => {
  await add("Pay", "Green");
  const id = sentToFrame.at(-1)!.list[0].id;
  await say({ ck: CK, type: "open", id, rect });
  await type("Green, and bigger");
  let done = (_: Response) => {};
  answer = () => new Promise<Response>((r) => { done = r; });
  await click(button("Send 1 comment"));
  await click(button("Save"));
  await act(async () => { done(Response.json({})); await Bun.sleep(5); });
  expect(cards()).toEqual(["1. Green, and biggerButton: Pay"]);
});

test("another tab's comments aren't written over", async () => {
  await add("Pay", "Green");
  close();
  const saved = JSON.parse(localStorage.getItem(KEY)!);
  saved.v.push({ ...saved.v[0], id: "m_tab2", note: "From the other tab" });
  localStorage.setItem(KEY, JSON.stringify(saved)); // its event never came
  await open();
  await add("Title", "Shorter");
  expect(cards()).toHaveLength(3);
});

test("the page can't take the keyboard while a comment is being written", async () => {
  await pick("Pay");
  await act(async () => {
    q("iframe")!.focus();
    window.dispatchEvent(new Event("blur"));
    await Bun.sleep(5);
  });
  expect(document.activeElement === q(".mc-note")).toBe(true);
});

test("a comment is changed and deleted", async () => {
  await add("Pay", "Green");
  const id = sentToFrame.at(-1)!.list[0].id;
  await click(q(".mc-open"));
  expect(sentToFrame.at(-1)).toMatchObject({ type: "open", id });
  await say({ ck: CK, type: "open", id, rect });
  expect(q<HTMLTextAreaElement>(".mc-note")!.value).toBe("Green");
  await type("Red");
  await click(button("Save"));
  expect(cards()).toEqual(["1. RedButton: Pay"]);
  await click(q("[aria-label='Delete comment 1']"));
  expect(cards()).toEqual([]);
});

test("a comment whose part is gone stays and says so, can be edited, and one that moved gets its new place", async () => {
  await add("Pay", "Green");
  await add("Title", "Shorter");
  const [a, b] = sentToFrame.at(-1)!.list.map((c: { id: string }) => c.id);
  await say({ ck: CK, type: "parts", missing: [a, "m_other"], moved: [{ id: b, selector: "h2" }] });
  expect(cards()).toEqual(["1. GreenThis part isn't on the page now", "2. ShorterButton: Title"]);
  await click(q(".mc-open"));
  expect(q<HTMLTextAreaElement>(".mc-note")!.value).toBe("Green");
  await click(button("Cancel"));
  await click(button("Send 2 comments"));
  expect(posts[0].text).toContain("(This part was no longer on the page when I sent this.)\n   Green");
  expect(posts[0].text).toContain("selector `h2`\n   Shorter");
});

test("only this frame counts, unfinished words survive a tap on another part, and Escape stops picking first", async () => {
  await click(button("Comment"));
  await say({ ck: CK, type: "pick", rect, part: { kind: "button", words: "x", near: "", selector: "", key: "" } }, window);
  expect(q(".mc-editor")).toBeNull();
  await pick("Pay");
  await type("Half a tho");
  await pick("Title");
  expect(q(".mc-part")!.textContent).toBe("Button: Pay");
  expect(q<HTMLTextAreaElement>(".mc-note")!.value).toBe("Half a tho");
  await click(button("Cancel"));
  await click(button("Discard"));
  expect(cards()).toEqual([]);
  await say({ ck: CK, type: "done" });
  expect(button("Comment")).not.toBeNull();
});

test("on a phone the editor is a sheet that asks before it drops words", async () => {
  close();
  small = true;
  await open();
  await pick("Pay");
  expect(q("[role=dialog] h3")!.textContent).toBe("Comment");
  await type("Green");
  await click(button("Cancel"));
  expect(q("[role=alertdialog] h3")!.textContent).toBe("Discard draft?");
});

const asks = () => q("[role=alertdialog] h3")?.textContent ?? null;
test("on a computer Escape and Cancel ask before they drop words, and Escape goes back to them", async () => {
  await pick("Pay");
  await escape();
  expect([q(".mc-editor"), asks()]).toEqual([null, null]); // nothing typed: closed at once
  await pick("Pay");
  await type("Green");
  await escape();
  expect(asks()).toBe("Discard draft?");
  await escape();
  expect(asks()).toBeNull();
  expect(q<HTMLTextAreaElement>(".mc-note")!.value).toBe("Green");
  await click(button("Cancel"));
  expect(asks()).toBe("Discard draft?");
  await click(button("Discard"));
  expect([q(".mc-editor"), asks(), cards().length]).toEqual([null, null, 0]);
  // Save and Delete never ask; a comment opened and left as it was doesn't either.
  await add("Pay", "Green");
  const open = () => say({ ck: CK, type: "open", id: sentToFrame.at(-1)!.list[0].id, rect });
  await open();
  await click(button("Cancel"));
  expect([q(".mc-editor"), asks()]).toEqual([null, null]);
  await open();
  await type("Red");
  await click(button("Delete"));
  expect([q(".mc-editor"), asks(), cards().length]).toEqual([null, null, 0]);
});

test("a deleted comment comes back at its place with Undo, whatever else was deleted meanwhile", async () => {
  for (const x of ["A", "B", "C", "D"]) await add(x, x.toLowerCase());
  const all = cards();
  await remove(2);
  expect(toasts().map((t) => t.querySelector(".toast-text")!.textContent)).toEqual(["Comment deleted"]);
  await undo();
  expect(cards()).toEqual(all);
  await clearToasts();
  // Two beside each other, brought back in both orders: each has its own message.
  for (const order of [[0, -1], [-1, -1]]) {
    await remove(2);
    await remove(2);
    expect(cards()).toHaveLength(2);
    expect(toasts()).toHaveLength(2);
    for (const at of order) await undo(at);
    expect(cards()).toEqual(all);
    await clearToasts();
  }
  // Delete in the editor says it too, and words typed there but not saved are not what comes back.
  await say({ ck: CK, type: "open", id: sentToFrame.at(-1)!.list[0].id, rect });
  await type("half");
  await click(button("Delete"));
  await undo();
  expect(cards()).toEqual(all);
});

test("Undo after the other comments were sent adds it as a new unsent one", async () => {
  await add("Pay", "Green");
  await add("Title", "Shorter");
  await remove(1);
  await click(button("Send 1 comment"));
  await add("Card", "Bigger");
  await undo(0);
  expect(cards()).toEqual(["1. BiggerButton: Card", "2. GreenButton: Pay"]);
  expect(posts).toHaveLength(1);
});

test("Undo with no room left keeps the comment's Undo until there is", async () => {
  await add("Pay", "Green");
  const [one] = JSON.parse(localStorage.getItem(KEY)!).v;
  await remove(1);
  await act(async () => changeComments(KEY, () => Array.from({ length: 50 }, (_, i) => ({ ...one, id: `m_x${i}` }))));
  await undo();
  expect(cards()).toHaveLength(50);
  await remove(50);
  await undo(0);
  expect(cards()).toHaveLength(50);
  expect(localStorage.getItem(KEY)).toContain(one.id);
});

test("the picking script: a tap picks instead of using the page, says what the part is, and finds it again", async () => {
  close();
  document.body.innerHTML = `<h1>Hi</h1><div class="row"><b>Lamp</b><button class="e">Edit</button></div><div class="row"><b>Book</b><button class="e"><i>Edit</i></button></div><input id="card" placeholder="Card number">`;
  Element.prototype.getClientRects = (() => [1]) as unknown as typeof Element.prototype.getClientRects;
  const out: Record<string, any>[] = [];
  const real = window.postMessage;
  window.postMessage = ((m: Record<string, unknown>) => { out.push(m); }) as typeof window.postMessage;
  const used = mock(() => {});
  const book = document.querySelectorAll("button")[1];
  commentsInFrame({ ck: CK, kinds: KINDS, words: 120, selector: 300, key: 200 });
  book.addEventListener("click", used);
  const tell = (m: object) => say({ ck: CK, ...m }, window);
  try {
    expect(out.at(-1)).toEqual({ ck: CK, type: "ready" });
    book.click();
    expect(used).toHaveBeenCalledTimes(1); // off: the page works as before
    await tell({ type: "show", on: true, list: [], at: null });
    book.querySelector("i")!.click();
    expect(used).toHaveBeenCalledTimes(1);
    const { part } = out.at(-1)!;
    expect(part).toMatchObject({ kind: "button", words: "Edit", selector: "div.row:nth-of-type(2) > button.e" });
    expect(part.near).toContain("Book");
    q("#card")!.click();
    expect(out.at(-1)!.part).toMatchObject({ kind: "field", words: "Card number", selector: "#card" });
    // The page is another one now: a row more on top. The second "Edit" is Lamp's; ours is the third.
    document.querySelector("h1")!.insertAdjacentHTML("afterend", `<div class="row"><b>Mug</b><button class="e">Edit</button></div>`);
    await tell({ type: "show", on: true, at: null, list: [{ id: "m_a", n: 1, selector: part.selector, key: part.key }, { id: "m_b", n: 2, selector: "h4", key: "h4|Bye|" }] });
    expect(out.at(-1)).toMatchObject({ type: "parts", missing: ["m_b"], moved: [{ id: "m_a", selector: "div.row:nth-of-type(3) > button.e" }] });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(out.at(-1)).toMatchObject({ type: "done" });
  } finally {
    await tell({ type: "show", on: false, list: [], at: null });
    window.postMessage = real;
    document.querySelector("ck-comments")?.remove();
    root = createRoot(document.body.appendChild(document.createElement("div")));
  }
});
