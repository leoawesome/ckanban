import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import { settled, until as wait } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost/" });
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
afterAll(() => GlobalRegistrator.unregister());
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { NotificationsDialog } = await import("./NotificationsDialog");
const { setHelperStatus } = await import("./helper");

function fixture() {
  const original = globalThis.fetch;
  const requests: { method: string; path: string; body?: string; reply: (ok?: boolean) => void }[] = [];
  const line = { id: "a/b", text: "First" };
  globalThis.fetch = ((path: string, init: RequestInit) => {
    if (path === "/api/helper") return Promise.resolve(Response.json(null));
    if (path === "/api/messages/alerts?count=1") return Promise.resolve(Response.json({ open: 0 }));
    if (path === "/api/notify") return Promise.resolve(Response.json({ webhookUrl: "", channels: [] }));
    return new Promise<Response>(resolve => {
      requests.push({ path, method: init.method!, body: init.body as string, reply: (ok = true) =>
        resolve(ok ? Response.json({ line, lines: init.method === "POST" ? [line] : [] }) : new Response("Failed", { status: 400 })) });
    });
  }) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let closed = false;
  root.render(createElement(NotificationsDialog, { profile: "fern", start: "knows", onClose: () => { closed = true; } }));
  return { requests, closed: () => closed, cleanup() { root.unmount(); host.remove(); globalThis.fetch = original; } };
}

const input = () => document.querySelector<HTMLInputElement>("input[maxlength]")!;
const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent.includes(label))!;
function type(value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
  input().dispatchEvent(new Event("input", { bubbles: true }));
}
function enter(repeat = false) {
  input().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter", repeat }));
}

test("a late save or load cannot erase a newer preference or undo a write", async () => {
  const { requests, cleanup } = fixture();
  try {
    await wait(() => !!input() && !!requests.length);
    type(" First ");
    await wait(() => !button("Add").disabled);
    enter();
    type("Second");
    requests[1].reply();
    await wait(() => !!button("Remove"));
    expect(input().value).toBe("Second");
    requests[0].reply();
    await settled(20);
    button("Remove").click();
    expect(requests.map(r => [r.method, r.path, r.body ?? null])).toEqual([
      ["GET", "/api/helper/feedback", null],
      ["POST", "/api/helper/feedback", '{"text":"First"}'],
      ["DELETE", "/api/helper/feedback/a%2Fb", null],
    ]);
    requests[2].reply();
    await wait(() => !button("Remove"));
    enter();
    type("");
    type("Second");
    requests[3].reply();
    await wait(() => !!button("Remove"));
    expect(input().value).toBe("Second");
  } finally { cleanup(); }
});

test("pending Add survives section changes, ignores repeat and allows deliberate retry", async () => {
  const { requests, cleanup, closed } = fixture();
  try {
    await wait(() => !!input() && !!requests.length);
    requests[0].reply();
    type("First");
    enter();
    enter();
    button("What I hear about").click();
    await wait(() => !input());
    button("knows about you").click();
    await wait(() => !!input());
    expect(input().value).toBe("First");
    enter();
    expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
    requests[1].reply(false);
    await wait(() => !!document.querySelector(".form-error"));
    enter(true);
    expect(input().value).toBe("First");
    document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    await wait(() => !!button("Discard"));
    button("Cancel").click();
    await wait(() => !button("Discard"));
    expect(closed()).toBe(false);
    expect(input().value).toBe("First");
    button("Add").click();
    const posts = requests.filter(r => r.method === "POST");
    expect(posts.map(r => r.body)).toEqual(['{"text":"First"}', '{"text":"First"}']);
    posts[1].reply();
    await wait(() => input().value === "");
    expect(document.activeElement).toBe(input());
  } finally { cleanup(); }
});

test("discarding and reopening isolates the next draft from a pending response", async () => {
  const first = fixture();
  try {
    await wait(() => !!input() && !!first.requests.length);
    type("First");
    enter();
    await wait(() => first.requests.length === 2);
    button("Close").click();
    await wait(() => !!button("Discard"));
    button("Discard").click();
    await wait(first.closed);
  } finally { first.cleanup(); }
  const next = fixture();
  try {
    await wait(() => !!input() && !!next.requests.length);
    expect(input().value).toBe("");
    type("Second");
    first.requests[1].reply();
    next.requests[0].reply();
    await wait(() => !!document.body.textContent?.includes("Nothing yet"));
    expect(input().value).toBe("Second");
    expect(button("Remove")).toBeUndefined();
  } finally { next.cleanup(); }
});

const KINDS = ["questions", "proposal", "review", "failed", "stalled", "limit", "blocked", "huddle", "reply", "message"];
type Ch = { on: boolean; ready: boolean };
/** The window on made-up saved settings; every save is kept in `saves`. */
function windowWith(o: { helper?: boolean; mac?: Ch; push?: Ch; webhook?: Ch; url?: string; start?: string } = {}) {
  const original = globalThis.fetch;
  const mac = o.mac ?? { on: true, ready: true }, push = o.push ?? { on: false, ready: false }, webhook = o.webhook ?? { on: false, ready: false };
  let state: Record<string, unknown> = {
    webhookUrl: o.url ?? "", format: "auto", helper: o.helper ?? true, mac: mac.on, push: push.on, webhookOn: webhook.on, sendFromAlerts: false,
    kinds: Object.fromEntries(KINDS.map((k) => [k, k !== "reply"])), lastSentAt: null, focusHint: "Focus text",
    reachLine: (push.on && push.ready) || (webhook.on && webhook.ready) ? null : "I can only reach you on this Mac", ntfyTopicSuggestion: "https://ntfy.sh/mine", ntfyWarning: "Anyone with the topic can read it.",
    channels: [{ name: "mac", ...mac, detail: "A banner" }, { name: "push", ...push, detail: "Phones" }, { name: "webhook", ...webhook, detail: "Address" }],
  };
  const helper = { on: true, line: "@pip is watching", by: { name: "pip", handle: "pip" }, night: { start: "22:00", end: "07:00" }, nightOptIn: null, model: "sonnet", today: {}, ai: "claude" };
  const saves: unknown[] = [];
  // The page reads the status once for every window; hand it over as that read would.
  setHelperStatus(helper as never);
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (path === "/api/notify") {
      if (body) {
        saves.push(body);
        state = { ...state, ...body, kinds: { ...(state.kinds as object), ...body.kinds } };
        state.channels = (state.channels as { name: string }[]).map((c) => ({ ...c, on: state[{ mac: "mac", push: "push", webhook: "webhookOn" }[c.name]!] }));
      }
      return Response.json(state);
    }
    if (path === "/api/helper") return Response.json(helper);
    if (path.startsWith("/api/helper/feedback")) return Response.json({ lines: [] });
    if (path.startsWith("/api/messages/alerts")) return Response.json({ open: 0 });
    return new Promise<Response>(() => {});
  }) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  root.render(createElement(NotificationsDialog, { profile: "fern", start: o.start as never, onClose() {} }));
  return { saves, cleanup() { root.unmount(); host.remove(); setHelperStatus(null); globalThis.fetch = original; } };
}
const rows = () => [...document.querySelectorAll<HTMLElement>(".notify-modal .auto-item")];
const row = (title: string) => rows().find((r) => r.querySelector(".auto-item-name")!.textContent!.startsWith(title))!;
const grey = (title: string) => row(title).querySelector<HTMLElement>(".auto-item-sub")!;
const text = () => document.querySelector(".notify-pane")!.textContent!;
const control = (label: string) => document.querySelector<HTMLInputElement>(`.notify-pane [aria-label="${label}"]`);
const shown = () => wait(() => rows().length > 0 && !!document.querySelector(".notify-pane section"));

test("five rows in order, without dots", async () => {
  const { cleanup } = windowWith();
  try {
    await shown();
    expect(rows().map((r) => r.querySelector(".auto-item-name")!.textContent!.replace(/@\S+/, "@x"))).toEqual(
      ["What I hear about", "Where alerts reach me", "My night", "Sounds and coming back", "What @x knows about you"]);
    expect(document.querySelectorAll(".auto-list .auto-dot")).toHaveLength(0);
    expect(grey("What I hear about").textContent).toEndWith("watches · 9 of 10 kinds");
  } finally { cleanup(); }
});

test("What I hear about: who watches, the ten kinds and the model, each saved as before", async () => {
  const { saves, cleanup } = windowWith();
  try {
    await shown();
    await wait(() => !!control("Model for alerts"));
    const kinds = [...document.querySelectorAll<HTMLInputElement>(".notify-kinds input")];
    expect(kinds).toHaveLength(10);
    kinds[8].click();
    control("Watch my alerts")!.click();
    await wait(() => saves.length === 2);
    expect(saves).toEqual([{ kinds: { reply: true } }, { helper: false }]);
    expect(text()).toContain("See what an urgent alert looks like");
    await wait(() => grey("What I hear about").textContent === "Nobody watches · 10 of 10 kinds");
    expect(text()).toContain("Notify me about");
  } finally { cleanup(); }
});

test("Where alerts reach me: Mac, phone, Send from the alert, and the folded address with its format", async () => {
  const { saves, cleanup } = windowWith({ push: { on: true, ready: true }, start: "push" });
  try {
    await shown();
    expect(row("Where alerts reach me").getAttribute("aria-current")).toBe("true");
    expect(text()).toContain("on and awake");
    expect(document.querySelectorAll(".notify-pane .ch-dot")).toHaveLength(2);
    const fold = document.querySelector<HTMLButtonElement>(".notify-pane button[aria-expanded]")!;
    expect(fold.textContent).toContain("Another app or web address");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(control("Message format")).toBeNull();
    fold.click();
    await wait(() => !!control("Message format"));
    for (const label of ["Mac", "Phone push", "Send messages from the alert"]) {
      document.querySelector<HTMLInputElement>(label === "Mac" ? ".notify-pane .ch-row input" : `.notify-pane [aria-label="${label}"]`)!.click();
      await settled(10);
      if (label === "Phone push") { control("Phone push")!.click(); await settled(10); }
    }
    control("ntfy")!.click();
    await wait(() => saves.length === 5);
    expect(saves).toEqual([{ mac: false }, { push: false }, { push: true }, { sendFromAlerts: true }, { webhookUrl: "https://ntfy.sh/mine", webhookOn: true }]);
  } finally { cleanup(); }
});

test("Hide the text in phone alerts saves at once and holds Send off while it is on; Send's saved choice comes back", async () => {
  const { saves, cleanup } = windowWith({ push: { on: true, ready: true }, start: "push" });
  const hide = () => control("Hide the text in phone alerts")!, send = () => control("Send messages from the alert")!;
  try {
    await shown();
    expect([hide().checked, send().disabled]).toEqual([false, false]);
    // Between Phone push and Send.
    expect([...document.querySelectorAll(".notify-pane .ch-list .ch-ttl")].slice(1, 4).map((t) => t.textContent)).toEqual(["Phone push", "Hide the text in phone alerts", "Send messages from the alert"]);
    send().click();
    await wait(() => send().checked);
    hide().click();
    await wait(() => send().disabled);
    expect(text()).toContain("Off while the text is hidden: you couldn't see what you send.");
    expect(text()).not.toContain("shows Send");
    send().click();
    await settled(10);
    hide().click();
    await wait(() => !send().disabled);
    expect(send().checked).toBe(true);
    expect(text()).toContain("shows Send");
    expect(saves).toEqual([{ sendFromAlerts: true }, { hidePhoneText: true }, { hidePhoneText: false }]);
    // Only with Phone push on.
    control("Phone push")!.click();
    await wait(() => !control("Hide the text in phone alerts"));
  } finally { cleanup(); }
});

test("ntfy that is on shows open, with its address", async () => {
  const { cleanup } = windowWith({ webhook: { on: true, ready: true }, url: "https://ntfy.sh/mine", start: "push" });
  try {
    await shown();
    expect(control("ntfy topic address")!.value).toBe("https://ntfy.sh/mine");
    expect(grey("Where alerts reach me").textContent).toEndWith(" · ntfy");
    expect(document.querySelector(".notify-reach")).toBeNull();
  } finally { cleanup(); }
});

test("a channel that is on but can't reach him is named in the row's grey line, as a warning", async () => {
  const { cleanup } = windowWith({ push: { on: true, ready: false } });
  try {
    await shown();
    expect(grey("Where alerts reach me").textContent).toEndWith(" · phone not working");
    expect(grey("Where alerts reach me").querySelector(".warn")!.textContent).toBe("phone not working");
  } finally { cleanup(); }
  const off = windowWith({ mac: { on: false, ready: true } });
  try {
    await shown();
    expect(grey("Where alerts reach me").textContent).toBe("Off everywhere");
    expect(!!grey("Where alerts reach me").querySelector(".warn")).toBe(false);
  } finally { off.cleanup(); }
});

test("the amber line is a button that opens Where alerts reach me", async () => {
  const { cleanup } = windowWith();
  try {
    await shown();
    const line = document.querySelector<HTMLButtonElement>("button.notify-reach")!;
    expect(line.textContent).toContain("Turn on a phone channel");
    line.click();
    await wait(() => !!control("Phone push"));
    expect(row("Where alerts reach me").getAttribute("aria-current")).toBe("true");
  } finally { cleanup(); }
});

test("night, sounds and coming back keep their settings", async () => {
  const { cleanup } = windowWith({ start: "night" });
  try {
    await shown();
    await wait(() => !!control("Wake me at night"));
    expect(control("Night starts")!.value).toBe("22:00");
    expect(text()).toContain("Focus text");
    row("Sounds and coming back").click();
    await wait(() => !!control("Show what changed when I come back"));
    expect(control("Sound when something is urgent")).not.toBeNull();
    expect(control("Sound when any other ticket needs you")).not.toBeNull();
    expect(control("Sound when a ticket finishes")).not.toBeNull();
    const before = grey("Sounds and coming back").textContent;
    control("Show what changed when I come back")!.click();
    await wait(() => grey("Sounds and coming back").textContent !== before);
  } finally { cleanup(); }
});

test("ntfy switched on without an address (a new board) isn't called broken: the folded box says it has no address", async () => {
  const { cleanup } = windowWith({ webhook: { on: true, ready: false }, start: "push" });
  try {
    await shown();
    expect(grey("Where alerts reach me").textContent).not.toContain("ntfy");
    expect(!!grey("Where alerts reach me").querySelector(".warn")).toBe(false);
    const fold = document.querySelector<HTMLButtonElement>(".notify-pane button[aria-expanded]")!;
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(fold.textContent).toContain("no address yet");
  } finally { cleanup(); }
});
