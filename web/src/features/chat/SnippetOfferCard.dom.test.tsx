import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { SnippetOffer, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/demo" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../../lib/api");
const { SnippetOfferCard } = await import("./SnippetOfferCard");

const offer: SnippetOffer = {
  state: "open", name: "improve-in-rounds", text: "Check one part at a time.\nStop after 3 clean rounds.", earlierId: "t_1", earlierTitle: "Uiux improvement",
  earlierAt: "2026-12-19T10:00:00.000Z", madeAt: "2026-12-22T10:00:00.000Z", at: "2026-12-22T10:01:00.000Z",
};
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
const errors: string[] = [];
const show = (o: SnippetOffer) => act(async () => root.render(<SnippetOfferCard slug="b" ticketId="t_2" offer={o} onError={(m) => errors.push(m)} />));
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === label)!;
const click = (label: string) => act(async () => button(label).click());

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  errors.length = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  mock.restore();
});

test("the offer names the earlier ticket, and the steps open and close", async () => {
  await show(offer);
  expect(host.textContent).toContain("Save these steps?");
  expect(host.textContent).toContain("@improve-in-rounds");
  expect(host.textContent).toMatch(/You asked for the same steps in "Uiux improvement" on .*19/);
  const steps = host.querySelector<HTMLElement>(".snippet-offer-steps")!;
  expect(steps.hidden).toBe(true);
  await click("Show steps");
  expect(steps.hidden).toBe(false);
  expect(button("Hide steps").getAttribute("aria-expanded")).toBe("true");
  await click("Hide steps");
  expect(steps.hidden).toBe(true);
});

test("Save sends once while it saves, and a saved offer says how to use it", async () => {
  let done!: (t: Ticket) => void;
  const save = spyOn(api, "answerSnippetOffer").mockImplementation(() => new Promise((r) => { done = r; }));
  await show(offer);
  const b = button("Save snippet");
  await act(async () => { b.click(); b.click(); });
  expect(save.mock.calls).toEqual([["b", "t_2", { state: "saved", name: "improve-in-rounds" }]]);
  await act(async () => done({} as Ticket));
  await show({ ...offer, state: "saved" });
  expect(host.textContent).toBe("Saved@improve-in-roundsType @improve-in-rounds in any new ticket to use it.");
  expect(host.querySelector("button")).toBeNull();
});

test("a taken name is said on the card, where another one can be typed", async () => {
  const save = spyOn(api, "answerSnippetOffer").mockImplementation(async (_s, _i, a) => {
    if (a.state === "saved" && a.name === "improve-in-rounds") throw Error("@improve-in-rounds already exists on all boards");
    return {} as Ticket;
  });
  await show(offer);
  expect(host.querySelector("input")).toBeNull();
  await click("Save snippet");
  expect(host.querySelector("[role=alert]")!.textContent).toBe("@improve-in-rounds already exists on all boards. Choose another name.");
  expect(errors).toEqual([]);
  const input = host.querySelector("input")!;
  expect(input.getAttribute("aria-invalid")).toBe("true");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "ui-rounds");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(host.querySelector("[role=alert]")).toBeNull();
  await click("Save snippet");
  expect(save.mock.calls.at(-1)![2]).toEqual({ state: "saved", name: "ui-rounds" });
});

test("Not now hides the card; another failure goes to the page's message", async () => {
  const fail = spyOn(api, "answerSnippetOffer").mockRejectedValue(Error("offline"));
  await show(offer);
  await click("Not now");
  expect(fail.mock.calls[0]![2]).toEqual({ state: "dismissed" });
  expect(errors).toEqual(["offline"]);
  expect(button("Not now").disabled).toBe(false);
  await show({ ...offer, state: "dismissed" });
  expect(host.innerHTML).toBe("");
});

test("an offer whose name or text isn't text (a damaged ticket file) shows no card", async () => {
  for (const bad of [{ name: { a: 1 } }, { text: { a: 1 } }, { text: undefined }, { name: 5, state: "saved" }]) {
    await show({ ...offer, ...bad } as unknown as SnippetOffer);
    expect(host.innerHTML).toBe("");
  }
});
