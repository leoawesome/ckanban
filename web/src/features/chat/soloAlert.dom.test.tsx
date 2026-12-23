// The alerts about no ticket: a logged-out browser offers Sign in, an automation offers itself, on the card and its page.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { AlertCard } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/demo" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { addEventListener() {} close() {} }, BroadcastChannel: undefined });
afterAll(() => GlobalRegistrator.unregister());
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { helperApi } = await import("../helper/helper");
const { WaitingCard } = await import("./Alerts");
const { MessagePage } = await import("./Messages");

const at = "2026-12-24T01:00:00.000Z";
const about = {
  signIn: { browserId: "b_1", browserName: "Work", site: "WhatsApp" },
  automation: { board: "west", boardName: "West", loopId: "ab12", name: "Orders" },
};
const card = (extra: Partial<AlertCard>): AlertCard => ({ id: "m_1", firstId: "m_1", key: null, at, lastAt: at, oneLine: "It broke", board: null, boardName: null, ticketId: null, title: null, reminders: 0, tickets: 0, ...extra });
const message = (extra: object) => ({ id: "m_1", at, level: "urgent", oneLine: "It broke", text: "It broke", why: null, items: [], sends: [], readAt: at, itemState: {}, ...extra });
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
const buttons = (within: string) => [...host.querySelectorAll<HTMLButtonElement>(`${within} button`)].map((b) => b.textContent || b.getAttribute("aria-label"));
const click = (label: string) => act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => (b.textContent || b.getAttribute("aria-label")) === label)!.click());
const showCard = (extra: Partial<AlertCard>) => act(async () => root.render(<WaitingCard card={card(extra)} now={Date.parse(at)} onDone={() => {}} fromInbox={false} />));
async function showPage(extra: object) {
  spyOn(helperApi, "message").mockResolvedValue(message(extra) as never);
  await act(async () => root.render(<MessagePage id="m_1" draft={{ current: { id: "", text: "" } }} onBack={() => {}} onOpenTicket={() => {}} />));
}
let opened = 0;
const onOpen = () => { opened++; };

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  opened = 0;
  location.hash = "#/demo";
  window.addEventListener("ckanban:open-browsers", onOpen);
  globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.removeEventListener("ckanban:open-browsers", onOpen);
  mock.restore();
});

test("a logged-out browser: Sign in opens Browsers, Stop reminders is in the menu", async () => {
  await showCard({ signIn: about.signIn });
  expect(buttons(".alert-acts")).toEqual(["Sign in", "More for this alert"]);
  await click("Sign in");
  expect(opened).toBe(1);
  await click("More for this alert");
  expect(buttons(".alert-menu").map((b) => b?.split("Seen")[0])).toEqual(["Stop reminders", "Not urgent", "Details"]);

  await showPage({ signIn: about.signIn });
  expect(buttons(".msg-actions")).toEqual(["Sign in", "More for this alert"]);
  await click("Sign in");
  expect(opened).toBe(2);
});

test("an automation: Open automation goes to it on its board, and the card names the board", async () => {
  await showCard({ automation: about.automation });
  expect(host.querySelector(".alert-meta")?.textContent).toContain("West");
  await click("Open automation");
  expect(location.hash).toBe("#/west?automation=ab12");
  // The ordinary notice (its checks keep failing) has the same button, and nothing to stop.
  await showPage({ level: "message", automation: about.automation });
  expect(buttons(".msg-actions")).toEqual(["Open automation"]);
});

test("over by itself: the page says since when and has no buttons left", async () => {
  await showPage({ signIn: about.signIn, endedAt: at });
  expect(host.querySelector(".msg-opened")?.textContent).toStartWith("No longer waiting since ");
  expect(host.querySelector(".msg-actions")).toBeNull();
});

test("a practice alert and one from before this keep Stop reminders as the main button", async () => {
  await showCard({ practice: true });
  expect(buttons(".alert-acts")[0]).toBe("Stop reminders");
  await showCard({});
  expect(buttons(".alert-acts")[0]).toBe("Stop reminders");
});
