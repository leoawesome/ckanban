import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { AlwaysOk, SentMessage } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/demo" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { addEventListener() {} close() {} } });
afterAll(() => GlobalRegistrator.unregister());
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../../lib/api");
const { SentMessagesDialog } = await import("./SentMessagesDialog");

const row = (n: number, more: Partial<SentMessage> = {}): SentMessage => ({ id: `m_${n}`, at: "2026-12-23T10:00:00.000Z", board: "b", ticketId: "t_1", title: "Book", to: `Person ${n}`, where: "WhatsApp", text: "Hello", via: "phone", ...more });
const rule: AlwaysOk = { id: "ok_1", kind: "status", where: "Slack", to: "#mobile-core", place: '#mobile-core, thread "Login fix"', at: "2026-12-23T10:00:00.000Z", used: 3 };
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
const click = (label: string) => act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!.click());
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  mock.restore();
});

test("lists what is always OK and what went out, a page at a time; Remove takes one away", async () => {
  spyOn(api, "alwaysOk").mockImplementation(() => Promise.resolve([rule]));
  const page = spyOn(api, "sentMessages").mockImplementation((before) => Promise.resolve(before ? { rows: [row(1, { via: "always" }), row(0, { ticketId: null, bot: "pip1", title: "Pip's chat" })], before: null } : { rows: [row(3), row(2, { edited: true })], before: 99 }));
  const remove = spyOn(api, "removeAlwaysOk").mockImplementation(() => Promise.resolve(rule));
  const opened: string[] = [];
  await act(async () => root.render(<SentMessagesDialog onClose={() => {}} onOpenTicket={(b, id) => opened.push(`${b}/${id}`)} onOpenChat={(bot) => opened.push(bot)} />));
  const text = () => document.querySelector(".sent-body")!.textContent!;
  expect(text()).toContain('Slack, #mobile-core, thread "Login fix" · used 3 times');
  expect(text()).toContain("you tapped Send on your phone");
  expect(text()).toContain("you edited it, then sent");
  expect(text()).not.toContain("Person 1");
  await click("Show more");
  expect(page.mock.calls.map((c) => c[0])).toEqual([undefined, 99]);
  expect(text()).toContain("Person 1");
  expect(document.body.textContent).not.toContain("Show more");
  await click("Remove");
  expect(remove.mock.calls).toEqual([["ok_1"]]);
  expect(text()).toContain("Nothing goes out without asking you.");
  await click("Open the ticket");
  await click("Open Pip's chat");
  expect(opened).toEqual(["b/t_1", "pip1"]);
});
