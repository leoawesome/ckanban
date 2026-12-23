// "Call a meeting" with teammates picked by hand (happy-dom): no more than fit in one meeting can be picked.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} } });
window.matchMedia = ((q: string) => ({ matches: q.includes("reduced-motion"), media: q, addEventListener() {}, removeEventListener() {} })) as never;

const squads = [{ name: "duo", label: "Duo", purpose: "Two looks", of: 1, canCome: 1, allAt: null, credit: null, creditNow: null, people: [{ handle: "m0", ai: "claude", canCome: true, restsTill: null }] }];
let withSquad = false;
const teammates = Array.from({ length: 9 }, (_, i) => ({ handle: `m${i}`, botId: `m${i}`, ai: "claude", canCome: true, restsTill: null, why: null, credit: null }));
globalThis.fetch = (async (url: string) => !String(url).includes("/meeting/options") ? new Response("{}", { status: 503 }) : new Response(JSON.stringify({ ticketId: "t", squads: withSquad ? squads : [], teammates, open: null }), { headers: { "content-type": "application/json" } })) as never;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MeetingSheet } = await import("./MeetingSheet");
const { StartHuddle } = await import("./HuddleStart");
const { api } = await import("../../lib/api");
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

test("seven is the most: the others can't be ticked until one is taken off", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const nothing = () => {};
  await act(async () => { root.render(createElement(MeetingSheet, { slug: "b", ticketId: "t", onStarted: nothing, onLook: nothing, onMore: nothing, onClose: nothing })); });
  await settle();
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
  expect(boxes()).toHaveLength(9);
  for (let i = 0; i < 9; i++) await act(async () => { boxes()[i].click(); });
  expect(boxes().filter((b) => b.checked)).toHaveLength(7);
  expect(boxes().slice(7).every((b) => b.disabled)).toBe(true);
  expect(document.body.textContent).toContain("7 is the most that fit in one meeting.");
  await act(async () => { boxes()[0].click(); });
  expect(boxes().every((b) => !b.disabled)).toBe(true);
  await act(async () => { root.unmount(); });
});

/** Types `question`, picks `hands`, taps "Change who does what…" and returns what the whole form then shows. */
async function wholeForm(question: string, hands: number[]) {
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  const nothing = () => {};
  let seed: unknown;
  await act(async () => { root.render(createElement(MeetingSheet, { slug: "b", ticketId: "t", onStarted: nothing, onLook: nothing, onClose: nothing, onMore: (s) => { seed = s; } })); });
  await settle();
  const area = document.querySelector<HTMLTextAreaElement>(".dk-field textarea")!;
  if (question) await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, question);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  for (const i of hands) await act(async () => { document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[i].click(); });
  await act(async () => { document.querySelector<HTMLButtonElement>(".dk-more-form")!.click(); });
  const bots = teammates.map((t) => ({ botId: t.handle, name: t.handle, label: t.handle }));
  Object.assign(api, {
    huddleRoles: async () => ({ roles: [], bots, defaultBotId: "m0" }), teammates: async () => ({ teammates: [] }),
    huddleTemplates: async () => [{ name: "duo", label: "Duo", description: "", roster: [{ botId: "m0" }, { botId: "m5" }] }],
  });
  await act(async () => {
    root.render(createElement(StartHuddle, { slug: "b", ticket: { id: "t", title: "Ticket title", body: "" }, tickets: [], onError: nothing, onStarted: nothing, seed: { seed, n: 1 } } as never));
  });
  await settle();
  const out = { topic: document.querySelector<HTMLTextAreaElement>(".hs-topic")!.value, seats: [...document.querySelectorAll('[aria-label^="Remove "]')].map((b) => b.getAttribute("aria-label")!.slice(7)) };
  await act(async () => { root.unmount(); });
  box.remove();
  return out;
}

test("the whole form keeps the typed question and the teammates picked by hand", async () => {
  expect(await wholeForm("Is it safe?", [2, 4])).toEqual({ topic: "Is it safe?", seats: ["m2", "m4"] });
});

test("the whole form keeps the typed question with a squad, and with nobody picked", async () => {
  withSquad = true;
  expect(await wholeForm("Is it safe?", [])).toEqual({ topic: "Is it safe?", seats: ["m0", "m5"] });
  withSquad = false;
  expect((await wholeForm("Is it safe?", [])).topic).toBe("Is it safe?");
});

test("with no question typed the whole form keeps the ticket's title", async () => {
  expect(await wholeForm("", [1])).toEqual({ topic: "Ticket title", seats: ["m1"] });
});
