// New ticket while the list of teammates isn't there: it can be saved for later, only a start waits for the list.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { NewTicketDialog } = await import("./NewTicketDialog");

type Props = Parameters<typeof NewTicketDialog>[0];
const PIP = "a".repeat(32), ROSA = "b".repeat(32);
const mate = (name: string, handle: string, isDefault: boolean, ai = "claude") => ({
  name, botId: name, handle, label: handle, does: "", face: null, aiOf: null,
  runsOn: { ai, aiName: ai, model: null, effort: null, modelLabel: null },
  scope: "global", gallery: null, canWork: true, isDefault, why: null, restsTill: null,
});
const list = (ai?: string) => ({ default: PIP, teammates: [mate(PIP, "pip", true, ai), mate(ROSA, "rosa", false)] }) as unknown as Props["mates"];
const nobody = { default: null, teammates: [mate(PIP, "pip", false)] } as unknown as Props["mates"];

let sent: Parameters<Props["onCreate"]>[0][];
let root: ReturnType<typeof createRoot>;
const draw = (mates: Props["mates"], more: Partial<Props> = {}) => act(async () => root.render(createElement(NewTicketDialog, {
  slug: "red", mates, onAddMate() {}, onSetup() {}, onClose() {}, onCreate: async (input) => { sent.push(input); }, ...more })));
beforeEach(() => { sent = []; root = createRoot(document.body.appendChild(document.createElement("div"))); });
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
});
const title = () => document.querySelector<HTMLInputElement>("#new-ticket-title")!;
const note = () => document.querySelector<HTMLTextAreaElement>("#new-ticket-note")!;
const main = () => document.querySelector<HTMLButtonElement>(".new-ticket-actions .btn.primary")!;
const later = () => document.querySelector<HTMLButtonElement>(".new-ticket-actions .btn.ghost")!;
const click = (b: Element) => act(async () => (b as HTMLElement).click());
const key = (k: string) => act(async () => { title().dispatchEvent(new KeyboardEvent("keydown", { key: k, metaKey: true, bubbles: true, cancelable: true })); });
const type = (box: Element, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, value);
  box.dispatchEvent(new Event("input", { bubbles: true }));
});
const picker = (label: string) => document.querySelector<HTMLElement>(`[aria-label^="${label} for this ticket"]`)!;
async function choose(label: string, option: string) {
  await click(picker(label));
  await click([...document.querySelectorAll('[role="option"]')].find((o) => o.textContent!.includes(option))!);
}

test("without the list Save for later works, the main button waits and says why", async () => {
  await draw(null);
  expect(later().disabled).toBe(true);
  await type(title(), "Bake bread");
  expect(main().disabled).toBe(true);
  expect(main().textContent).toStartWith("Loading teammates…");
  expect(main().title).not.toContain("Goes to");
  expect(later().disabled).toBe(false);
  await key("Enter");
  expect(sent).toEqual([]);
  await key("s");
  await click(later());
  expect(sent.map((s) => [s.title, s.status, s.teammate])).toEqual([["Bake bread", "backlog", undefined], ["Bake bread", "backlog", undefined]]);
});

test("a teammate named by a kept form goes along without the list", async () => {
  await draw(null, { initial: { title: "Bake bread", body: "", teammate: ROSA } });
  await click(later());
  expect(sent[0]!.teammate).toBe(ROSA);
});

test("what was typed and picked stays when the list comes", async () => {
  await draw(null);
  await type(title(), "Bake bread");
  await type(note(), "Three loaves");
  await click(document.querySelector('[aria-label="Model and effort"]')!);
  await choose("Effort", "High");
  await draw(list());
  expect([title().value, note().value]).toEqual(["Bake bread", "Three loaves"]);
  expect(picker("Effort").textContent).toContain("High");
  expect(main().textContent).toStartWith("Ask @pip");
  expect(main().disabled).toBe(false);
  await click(main());
  expect(sent[0]).toMatchObject({ status: "planning", effort: "high", teammate: PIP });
});

test("a model or effort picked for another AI than the teammate's goes", async () => {
  await draw(null);
  await type(title(), "Bake bread");
  await click(document.querySelector('[aria-label="Model and effort"]')!);
  await choose("Effort", "High");
  await draw(list("codex"));
  await click(main());
  expect(sent[0]!.effort).toBeUndefined();
});

test("a form that came back after a failure keeps its model and effort", async () => {
  const form = { title: "Bake bread", body: "Three loaves", files: "", outside: false, mode: "auto", teammate: ROSA, model: "opus", effort: "high" } as const;
  const reopened = { unsent: { id: "one", profile: "red", form, sent: "", status: "backlog", since: Date.now(), at: Date.now(), busy: false, left: true, tab: null, app: false } } as unknown as Props["reopened"];
  await draw(null, { reopened });
  await draw(list(), { reopened });
  await click(main());
  expect(sent[0]).toMatchObject({ title: "Bake bread", body: "Three loaves", status: "ready", teammate: ROSA, model: "opus", effort: "high" });
});

test("the list is there but nobody is picked: both wait for a choice", async () => {
  await draw(nobody);
  await type(title(), "Bake bread");
  expect(main().textContent).toStartWith("Choose a teammate");
  expect([main().disabled, later().disabled]).toEqual([true, true]);
  await key("s");
  expect(sent).toEqual([]);
});
