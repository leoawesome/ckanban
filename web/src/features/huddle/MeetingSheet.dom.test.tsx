// "Call a meeting" with teammates picked by hand (happy-dom): no more than fit in one meeting can be picked.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
window.matchMedia = ((q: string) => ({ matches: q.includes("reduced-motion"), media: q, addEventListener() {}, removeEventListener() {} })) as never;

const teammates = Array.from({ length: 9 }, (_, i) => ({ handle: `m${i}`, ai: "claude", canCome: true, restsTill: null, why: null, credit: null }));
globalThis.fetch = (async (url: string) => new Response(JSON.stringify(String(url).includes("/meeting/options") ? { ticketId: "t", squads: [], teammates, open: null } : {}), { headers: { "content-type": "application/json" } })) as never;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MeetingSheet } = await import("./MeetingSheet");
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
