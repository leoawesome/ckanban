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
const { cardFromHash, placeSendCards, setCardDraft, takeCardFromHash, unsure } = await import("./sendCards");
const { placeByTime } = await import("./chatTurns");

const base: Card = { id: "m_1", state: "waiting", version: 1, at: "2026-12-23T10:00:00.000Z", to: "Mei Ling", where: "WhatsApp", about: "answers her question", link: "https://web.whatsapp.com/", text: "Saturday at 10am?\nIs that OK?" };
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
const errors: string[] = [];
const onError = (m: string) => { errors.push(m); };
const show = (c: Card, running = false) =>
  act(async () => root.render(<SendCard slug="b" ticket={{ id: "t_1" }} card={c} running={running} onError={onError} />));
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
