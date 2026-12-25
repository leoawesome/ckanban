import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { SendCard as Card, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/demo" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../../lib/api");
const { SendAll, SendCard } = await import("./SendCard");
const { cardFromHash, finishCardAsk, heldPlaces, placeSendCards, setCardDraft, takeCardFromHash, unsure } = await import("./sendCards");
const { placeByTime } = await import("./chatTurns");

const base: Card = { id: "m_1", state: "waiting", version: 1, at: "2026-12-23T10:00:00.000Z", to: "Mei Ling", where: "WhatsApp", about: "answers her question", link: "https://web.whatsapp.com/", text: "Saturday at 10am?\nIs that OK?" };
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
const errors: string[] = [];
const onError = (m: string) => { errors.push(m); };
const DIR = "/data/b/tickets/t_1/outputs";
const TASK = "/data/b/tickets/t_9/outputs";
type Listed = { files: { name: string; size: number; updatedAt: string }[]; state: "loading" | "ready" | "unsure" };
const opened: string[][] = [];
const shown: (string | undefined)[] = [];
const show = (c: Card, running = false, outputs: Listed = { files: [], state: "ready" }) =>
  act(async () => root.render(<SendCard slug="b" ticket={{ id: "t_1", outputDir: DIR }} card={c} running={running} onError={onError} onShow={(el) => void shown.push(el.dataset.sendCard)}
    outputs={outputs} onOpenFile={(path, of) => void opened.push([path, of])} />));
const buttons = () => [...host.querySelectorAll("button")].map((b) => b.textContent);
const click = (label: string) => act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === label)!.click());
const type = (text: string) => act(async () => {
  const el = host.querySelector("textarea")!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const answered = () => Promise.resolve({ card: base, ticket: { id: "t_1" } as Ticket });

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  errors.length = 0;
  opened.length = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  for (const id of ["m_1", "m_2"]) setCardDraft(id, null);
  mock.restore();
});

test("Send names the version on screen, and a double tap sends once", async () => {
  let done!: () => void;
  const send = spyOn(api, "sendMessage").mockImplementation(() => new Promise((r) => { done = () => r({ card: base, ticket: { id: "t_1" } as Ticket }); }));
  await show({ ...base, version: 3 });
  expect(host.textContent).toContain("Send to Mei Ling?");
  expect(host.querySelector(".send-text")!.textContent).toBe(base.text);
  await act(async () => {
    const b = [...host.querySelectorAll("button")].find((x) => x.textContent === "Send")!;
    b.click();
    b.click();
  });
  expect(send.mock.calls).toEqual([["b", "t_1", "m_1", { version: 3, via: "ticket" }]]);
  await act(async () => done());
});

test("the edited text is what goes out, and stays when the AI changes the message meanwhile", async () => {
  const send = spyOn(api, "sendMessage").mockImplementation(answered);
  await show(base);
  await click("Edit");
  expect(host.querySelector("textarea")!.value).toBe(base.text);
  await type("Sunday at 2pm?");
  await show({ ...base, version: 2, text: "Monday?" });
  expect(host.querySelector("textarea")!.value).toBe("Sunday at 2pm?");
  expect(host.textContent).toContain("changed while you were typing");
  await click("Send this");
  expect(send.mock.calls[0]![3]).toEqual({ version: 2, via: "ticket", text: "Sunday at 2pm?" });
});

test("Always OK is offered only for a status reply in a Slack thread", async () => {
  const send = spyOn(api, "sendMessage").mockImplementation(answered);
  await show({ ...base, kind: "status" });
  expect(host.querySelector("input[type=checkbox]")).toBeNull();
  await show({ ...base, kind: "message", slack: { channel: "C1", thread: "1.2" } });
  expect(host.querySelector("input[type=checkbox]")).toBeNull();
  await show({ ...base, kind: "status", slack: { channel: "C1", thread: "1.2" } });
  await act(async () => host.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
  await click("Send");
  expect(send.mock.calls[0]![3]).toEqual({ version: 1, via: "ticket", always: true });
});

test("the card says where the message stands", async () => {
  await show({ ...base, state: "counting", goAt: new Date(Date.now() + 9_500).toISOString() });
  expect(host.textContent).toContain("Goes out in 10 s");
  expect(buttons()).toEqual(["Undo"]);
  await show({ ...base, state: "approved", given: "2026-12-23T10:01:00.000Z" }, true);
  expect(host.textContent).toContain("On its way");
  expect(buttons()).toEqual([]);
  // Its run ended without a word about it.
  await show({ ...base, state: "approved", given: "2026-12-23T10:01:00.000Z", unsure: true });
  expect(buttons()).toEqual(["Send again", "Close"]);
  await show({ ...base, state: "failed", error: "WhatsApp is signed out." });
  expect(host.textContent).toContain("WhatsApp is signed out.");
  expect(buttons()).toEqual(["Send again", "Edit", "Not now"]);
  await show({ ...base, state: "dismissed" });
  expect(buttons()).toEqual(["Bring it back"]);
  await show({ ...base, state: "sent", sentAt: "2026-12-23T10:03:00.000Z", sentText: "Saturday at 11am?" });
  expect(host.textContent).toContain("Sent to Mei Ling");
  expect(host.textContent).toContain("not the text you approved");
  expect(buttons()).toEqual([]);
});

test("a refused answer is said and the card stays", async () => {
  spyOn(api, "sendMessage").mockImplementation(() => Promise.reject(new Error("This message was already sent.")));
  await show(base);
  await click("Send");
  expect(errors).toEqual(["This message was already sent."]);
  expect(buttons()).toEqual(["Send", "Edit", "Not now"]);
});

test("Send both sends each card once, and isn't there while one is being changed", async () => {
  const send = spyOn(api, "sendMessage").mockImplementation(answered);
  const cards = [base, { ...base, id: "m_2", to: "Tan", version: 4 }, { ...base, id: "m_3", state: "sent" as const }];
  await act(async () => root.render(<SendAll slug="b" ticketId="t_1" cards={cards} onError={onError} />));
  await act(async () => setCardDraft("m_2", { text: "x", version: 4 }));
  expect(buttons()).toEqual([]);
  await act(async () => setCardDraft("m_2", null));
  await click("Send both");
  expect(send.mock.calls.map((c) => [c[2], c[3].version])).toEqual([["m_1", 1], ["m_2", 4]]);
});

test("an alert's address opens the card's text to change", async () => {
  expect(cardFromHash("#/b/t_1?read=x")).toBeNull();
  location.hash = "#/b/t_1?card=m_1&edit=1&read=msg";
  takeCardFromHash();
  expect(location.hash).toBe("#/b/t_1?read=msg");
  await show(base);
  expect(host.querySelector("textarea")!.value).toBe(base.text);
});

test("cards go where they were offered; an open one older than the loaded messages goes last", () => {
  const old = { ...base, id: "m_0", at: "2026-12-01T00:00:00.000Z" };
  const place = (l: Card[]) => new Map([[2, l.filter((c) => c.id !== "m_0")]]);
  const r = placeSendCards([old, base, { ...base, id: "m_2", state: "withdrawn" }], place, 5);
  expect([...r.at].map(([i, l]) => [i, l.map((c) => c.id)])).toEqual([[2, ["m_1"]], [5, ["m_0"]]]);
  expect(r.last).toBe("m_0");
  expect(placeSendCards([old], () => new Map(), null).at.size).toBe(0);
  // The main ticket's own run says nothing about a hidden task's message.
  expect([unsure({ ...base, state: "approved", unsure: true }, true), unsure({ ...base, state: "approved", unsure: true, from: "t_9" }, true)]).toEqual([false, true]);
});

test("a card goes after the reply of the turn that offered it, so that reply can't push its text out of view", () => {
  const at = (m: number) => `2026-12-23T10:0${m}:00.000Z`;
  const who = ["user", "claude", "claude", "user", "claude", "claude", "claude"];
  const times = [0, 1, 3, 4, 5, 7, 8].map(at);
  const put = (cards: Card[], n = who.length) => {
    const { at: m, last } = placeSendCards(cards, (l) => placeByTime(l, times.slice(0, n), { start: 0 }, true), n, who.slice(0, n));
    return { at: [...m].map(([i, l]) => [i, l.map((c) => c.id)]), last };
  };
  const one = { ...base, id: "one", at: at(2), state: "sent" } as Card;
  const two = { ...base, id: "two", at: at(6) };
  const three = { ...base, id: "three", at: "2026-12-23T10:07:30.000Z" };
  // Not past the user's next message, sent or not; two of one turn keep their order.
  expect(put([one, two, three])).toEqual({ at: [[3, ["one"]], [7, ["two", "three"]]], last: "three" });
  // The closing reply isn't written yet: at the end, where it stays once it is.
  expect(put([one, two], 5)).toEqual({ at: [[3, ["one"]], [5, ["two"]]], last: "two" });
});

test("a card the AI changed goes after the reply that changed it, but not while its text is open to change", async () => {
  const at = (m: number) => `2026-12-23T10:0${m}:00.000Z`;
  const who = ["user", "claude", "user", "claude", "user", "claude"];
  const times = [0, 1, 3, 4, 5, 7].map(at);
  const put = (cards: Card[]) => {
    const { at: m, last } = placeSendCards(cards, (l) => placeByTime(l, times, { start: 0 }, true), who.length, who, heldPlaces());
    return { at: [...m].map(([i, l]) => [i, l.map((c) => c.id)]), last };
  };
  const offered = { ...base, at: at(2) }, other = { ...base, id: "m_2", at: at(4) };
  const once = { ...offered, version: 2, askedAt: at(4) }, twice = { ...offered, version: 3, askedAt: at(6), text: "Monday?" };
  // An old card has no askedAt: it stays where it was offered.
  expect(put([offered, other])).toEqual({ at: [[2, ["m_1"]], [4, ["m_2"]]], last: "m_2" });
  expect(put([twice, other])).toEqual({ at: [[4, ["m_2"]], [6, ["m_1"]]], last: "m_1" });
  // The cards themselves come back, with the version he sees.
  expect(placeSendCards([twice], (l) => placeByTime(l, times, { start: 0 }, true), 6, who).at.get(6)![0]).toBe(twice);
  // Changed once, then Edit pressed, then changed again: it stands still, not back at its first place.
  await show(once);
  await click("Edit");
  await show(twice);
  await type("Tuesday?");
  expect(put([twice, other]).at).toEqual([[4, ["m_1", "m_2"]]]);
  await click("Cancel");
  expect(put([twice, other]).at).toEqual([[4, ["m_2"]], [6, ["m_1"]]]);
  finishCardAsk();
});

test("a card that moves when its text closes comes back into view, with the keyboard on Edit, never on Send", async () => {
  const send = spyOn(api, "sendMessage").mockImplementation(answered);
  shown.length = 0;
  const later = () => act(async () => { await new Promise((r) => setTimeout(r, 160)); });
  await show(base);
  await click("Edit");
  await click("Cancel");
  await later();
  expect(shown).toEqual([]);
  await click("Edit");
  await show({ ...base, version: 2, askedAt: "2026-12-23T10:30:00.000Z", text: "Monday?" });
  await click("Cancel");
  await later();
  expect(shown).toEqual(["m_1"]);
  expect(document.activeElement?.textContent).toBe("Edit");
  expect(send).not.toHaveBeenCalled();
});

const listed = (...names: string[]): Listed => ({ files: names.map((name) => ({ name, size: 10, updatedAt: "2026-12-23T09:00:00.000Z" })), state: "ready" });
const pics = () => [...host.querySelectorAll<HTMLImageElement>(".qthumb img")].map((i) => i.getAttribute("src"));
const names = () => [...host.querySelectorAll(".chat-file b, .send-files li")].map((x) => x.textContent.trim());
const V = "?v=2026-12-23T09%3A00%3A00.000Z";

test("the pictures that go out stand as thumbnails, and one opens in the photo viewer without closing Edit", async () => {
  await show({ ...base, files: [`${DIR}/shop front.png`, `${DIR}/art/menu.jpg`] }, false, listed("art/menu.jpg", "shop front.png"));
  expect(pics()).toEqual([`/api/profiles/b/tickets/t_1/outputs/shop%20front.png${V}`, `/api/profiles/b/tickets/t_1/outputs/art/menu.jpg${V}`]);
  expect(names()).toEqual([]);
  await click("Edit");
  await type("Sunday?");
  await act(async () => host.querySelectorAll<HTMLButtonElement>(".qthumb")[1]!.click());
  expect(document.querySelector(".photo-modal h3")!.textContent).toBe("menu.jpg");
  await act(async () => document.querySelector<HTMLButtonElement>(".photo-modal .icon-btn")!.click());
  expect(document.querySelector(".photo-modal")).toBeNull();
  expect(host.querySelector("textarea")!.value).toBe("Sunday?");
});

test("another file is a row with Open; one that isn't there says so, and Send still works", async () => {
  const send = spyOn(api, "sendMessage").mockImplementation(answered);
  await show({ ...base, files: [`${DIR}/price.pdf`, `${DIR}/gone.pdf`, `${DIR}/gone.png`] }, false, listed("price.pdf"));
  expect(names()).toEqual(["price.pdf", "gone.pdf", "gone.png"]);
  expect([...host.querySelectorAll(".chat-file")].map((r) => r.textContent!.includes("File not found"))).toEqual([false, true, true]);
  expect(pics()).toEqual([]);
  await click("Open");
  expect(opened).toEqual([[`${DIR}/price.pdf`, "t_1"]]);
  await click("Send");
  expect(send).toHaveBeenCalledTimes(1);
});

test("nothing is called missing before the list is there, and the pictures' place is kept", async () => {
  await show({ ...base, files: [`${DIR}/a.png`, `${DIR}/b.pdf`] }, false, { files: [], state: "loading" });
  expect(host.textContent).not.toContain("File not found");
  expect([pics(), host.querySelectorAll(".qthumb").length]).toEqual([[], 1]);
  // Nobody could say what is there: the picture itself tells.
  await show({ ...base, files: [`${DIR}/a.png`] }, false, { files: [], state: "unsure" });
  expect(pics()).toEqual(["/api/profiles/b/tickets/t_1/outputs/a.png"]);
  await act(async () => { host.querySelector(".qthumb img")!.dispatchEvent(new Event("error")); });
  expect(host.querySelector(".chat-file")!.textContent).toContain("File not found");
});

test("a path outside the ticket's Outputs keeps its name and is never asked for", async () => {
  const asked = spyOn(api, "outputs").mockImplementation(async () => []);
  const files = ["/etc/secret.png", `${DIR}/../ticket.png`, `${DIR}/./x.png`, `${DIR}//x.png`, `${DIR}-old/x.png`, `${TASK}/other.png`, "bare.png", "outputs/rel.png", DIR];
  await show({ ...base, files }, false, listed("ticket.png", "x.png", "bare.png", "rel.png"));
  expect(names()).toEqual(["secret.png", "ticket.png", "x.png", "x.png", "x.png", "other.png", "bare.png", "rel.png", "outputs"]);
  expect([pics(), host.querySelectorAll(".qthumb").length, asked.mock.calls]).toEqual([[], 0, []]);
  expect(host.textContent).not.toContain("File not found");
});

test("a task's card shows the task's own files", async () => {
  const asked = spyOn(api, "outputs").mockImplementation(async () => listed("offer.png", "offer.pdf").files);
  await show({ ...base, from: "t_9", files: [`${TASK}/offer.png`, `${TASK}/offer.pdf`, `${TASK}/gone.pdf`, `${DIR}/main.png`, "/data/b/tickets/t_8/outputs/x.png"] }, false, listed("main.png"));
  expect(asked.mock.calls).toEqual([["b", "t_9"]]);
  expect(pics()).toEqual([`/api/profiles/b/tickets/t_9/outputs/offer.png${V}`, `/api/profiles/b/tickets/t_1/outputs/main.png${V}`]);
  expect(names()).toEqual(["offer.pdf", "gone.pdf", "x.png"]);
  await click("Open");
  expect(opened).toEqual([[`${TASK}/offer.pdf`, "t_9"]]);
});

test("the files show in every state, and the sent card stays one line", async () => {
  const files = [`${DIR}/a.png`, `${DIR}/b.pdf`];
  for (const c of [{ state: "counting", goAt: new Date(Date.now() + 9_500).toISOString() }, { state: "failed" }, { state: "approved", unsure: true }, { state: "approved" }, { state: "dismissed" }] as Partial<Card>[]) {
    await show({ ...base, ...c, files }, false, listed("a.png", "b.pdf"));
    expect([pics().length, names()]).toEqual([1, ["b.pdf"]]);
  }
  await show({ ...base, state: "sent", files }, false, listed("a.png", "b.pdf"));
  expect([pics().length, names()]).toEqual([0, []]);
});

const onDay = (time: string) => { const d = new Date(); const [h, m, s] = time.split(":").map(Number); d.setHours(h!, m!, s ?? 0, 0); return d.toISOString(); };
/** A list with each file's own time today. */
const made = (files: Record<string, string>): Listed => ({ files: Object.entries(files).map(([name, at]) => ({ name, size: 10, updatedAt: onDay(at) })), state: "ready" });
const changed = () => [...host.querySelectorAll(".send-attach .send-note")].map((x) => x.textContent);

test("a waiting card says that its file was rewritten after he was asked, and Send still works", async () => {
  const send = spyOn(api, "sendMessage").mockImplementation(answered);
  const card = { ...base, at: onDay("13:59"), askedAt: onDay("14:00"), files: [`${DIR}/price.pdf`] };
  await show(card, false, made({ "price.pdf": "13:58" }));
  expect(changed()).toEqual([]);
  // The AI writes a file and then offers it; the two times may lie a moment apart.
  await show(card, false, made({ "price.pdf": "14:00:05" }));
  expect(changed()).toEqual([]);
  await show(card, false, made({ "price.pdf": "16:14" }));
  expect(changed()).toEqual(["The file changed at 16:14, after you were asked. Open it before you send."]);
  expect(buttons()).toEqual(["Open", "Send", "Edit", "Not now"]);
  await click("Send");
  expect(send.mock.calls[0]![3]).toEqual({ version: 1, via: "ticket" });
  // Offered again after the rewrite: he is asked about this file.
  await show({ ...card, version: 2, askedAt: onDay("16:15") }, false, made({ "price.pdf": "16:14" }));
  expect(changed()).toEqual([]);
  // A card from before `askedAt` goes by the time it was offered.
  await show({ ...card, askedAt: undefined }, false, made({ "price.pdf": "16:14" }));
  expect(changed()).toHaveLength(1);
});

test("several files make one line, a picture counts too, and a file outside Outputs says nothing", async () => {
  const card = { ...base, at: onDay("14:00"), files: [`${DIR}/price.pdf`, `${DIR}/shop.png`, `${DIR}/gone.pdf`, "/tmp/other.pdf"] };
  await show(card, false, made({ "price.pdf": "13:00", "shop.png": "16:14", "other.pdf": "16:20" }));
  expect(changed()).toEqual(["shop.png changed at 16:14, after you were asked. Open it before you send."]);
  await show(card, false, made({ "price.pdf": "16:09", "shop.png": "16:14" }));
  expect(changed()).toEqual(["2 files changed, the last at 16:14, after you were asked. Open them before you send."]);
  await show({ ...card, files: ["/tmp/other.pdf"] }, false, made({ "other.pdf": "16:20" }));
  expect(changed()).toEqual([]);
});

test("only a card that waits for his Send says it", async () => {
  const card = { ...base, at: onDay("14:00"), files: [`${DIR}/price.pdf`] }, files = made({ "price.pdf": "16:14" });
  for (const c of [{ state: "counting", goAt: new Date(Date.now() + 9_500).toISOString() }, { state: "approved" }, { state: "approved", unsure: true }, { state: "sent" }, { state: "failed" }, { state: "dismissed" }] as Partial<Card>[]) {
    await show({ ...card, ...c }, false, files);
    expect(changed()).toEqual([]);
  }
});

test("a task's files are looked at again when the chat goes on, not only when the card changes", async () => {
  let at = "13:58";
  const asked = spyOn(api, "outputs").mockImplementation(async () => made({ "offer.pdf": at }).files);
  const card = { ...base, at: onDay("14:00"), from: "t_7", files: [`/data/b/tickets/t_7/outputs/offer.pdf`] };
  const mine = made({});
  await show(card, false, mine);
  expect(changed()).toEqual([]);
  // Drawn again without anything new: nothing is asked.
  await show(card, true, { ...mine });
  expect(asked).toHaveBeenCalledTimes(1);
  at = "16:14";
  await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
  // A new message: the chat has its own list again, and the card asks for the task's.
  await show(card, false, made({}));
  expect(asked).toHaveBeenCalledTimes(2);
  expect(changed()).toEqual(["The file changed at 16:14, after you were asked. Open it before you send."]);
});
