// New ticket without a title: the description's first words are sent as one.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { NewTicketDialog } = await import("./NewTicketDialog");

const PIP = "a".repeat(32);
const mates = { default: PIP, teammates: [{
  name: PIP, botId: PIP, handle: "pip", label: "Pip", does: "", face: null, aiOf: null,
  runsOn: { ai: "claude", aiName: "Claude", model: null, effort: null, modelLabel: null },
  scope: "global", gallery: null, canWork: true, isDefault: true, why: null, restsTill: null,
}] } as never;
const EMPTY = "Empty: your first words become the title";
const file = (ext: string) => `[a](/api/attachments/${"b".repeat(32)}.${ext})`;
const title = () => document.querySelector<HTMLInputElement>("#new-ticket-title")!;
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent!.startsWith(text))!;
const press = (text: string) => act(async () => button(text).click());
const key = (k: string) => act(async () => { title().dispatchEvent(new KeyboardEvent("keydown", { key: k, metaKey: true, bubbles: true, cancelable: true })); });
const type = (s: string, value: string) => act(async () => {
  const box = document.querySelector(s)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, value);
  box.dispatchEvent(new Event("input", { bubbles: true }));
});

type Sent = { title: string; body: string; status: string; fromLink?: string; fromPicture?: true; id: string; changed: boolean };
let sent: Sent[] = [];
let answer: () => Promise<void> = async () => {};
let root: ReturnType<typeof createRoot> | null = null;
const open = () => act(async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(NewTicketDialog, { slug: "red", mates, onAddMate() {}, onSetup() {}, onClose() {},
    onCreate: async (input, _, once) => { sent.push({ ...input, id: once.requestId, changed: once.changed }); await answer(); } }));
});
beforeEach(() => { sent = []; answer = async () => {}; });
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
});
/** Off: the field asks for a title, both buttons are off and the keys do nothing. */
async function needsTitle(yes: boolean) {
  expect(title().required).toBe(yes);
  expect(button("Save for later").disabled).toBe(yes);
  expect(document.querySelector<HTMLButtonElement>(".btn.primary")!.disabled).toBe(yes);
  const before = sent.length;
  await key("s");
  await key("Enter");
  expect(sent.length > before).toBe(!yes);
}

test("own words are enough: the first ones go as the title, the description stays whole", async () => {
  await open();
  expect(title().placeholder).toBe("What needs doing?");
  await needsTitle(true);
  const body = "## Bake bread\n\nThree loaves for Saturday";
  await type("#new-ticket-note", body);
  expect(title().placeholder).toBe(EMPTY);
  expect(title().value).toBe("");
  await press("Save for later");
  expect(sent[0]).toMatchObject({ title: "Bake bread", body, status: "backlog" });
  expect(sent[0]!.fromLink).toBeUndefined();
  await needsTitle(false);
  expect(sent.at(-1)!.title).toBe("Bake bread");
});

test("the keys save and start it too", async () => {
  await open();
  await type("#new-ticket-note", "Bake bread");
  await key("Enter");
  expect(sent).toMatchObject([{ title: "Bake bread", status: "planning" }]);
});

test("a typed title wins", async () => {
  await open();
  await type("#new-ticket-note", "Bake bread");
  await type("#new-ticket-title", " Market ");
  await press("Save for later");
  expect(sent).toMatchObject([{ title: "Market", body: "Bake bread" }]);
});

test("only a link in the description: a link ticket, with the link once", async () => {
  await open();
  await type("#new-ticket-note", "https://www.example.com/a");
  expect(title().placeholder).toBe("What needs doing?");
  expect(document.querySelector(".new-ticket-link")!.textContent).toContain("Example.com link. @pip reads it, names the ticket");
  await press("Save for later");
  expect(sent).toMatchObject([{ title: "example.com link", body: "https://www.example.com/a", fromLink: "https://www.example.com/a" }]);
});

test("a picture without a title stays a picture ticket, also with words", async () => {
  await open();
  await type("#new-ticket-note", `Too wide\n!${file("png")}`);
  expect(title().placeholder).toBe("What needs doing?");
  await press("Save for later");
  expect(sent).toMatchObject([{ title: "", fromPicture: true }]);
});

test("words from another app or only a file still need a title", async () => {
  await open();
  for (const body of ["Shared from another app:\n> Pay now\n\n", file("pdf")]) {
    await type("#new-ticket-note", body);
    expect(title().placeholder).toBe("What needs doing?");
    await needsTitle(true);
  }
});

test("another try after no answer sends the same title and id", async () => {
  await open();
  await type("#new-ticket-note", "Bake bread");
  answer = async () => { throw new TypeError("Failed to fetch"); };
  await press("Save for later");
  expect(title().value).toBe("");
  await press("Save for later");
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]!);
  expect(sent[1]).toMatchObject({ title: "Bake bread", changed: false });
});
