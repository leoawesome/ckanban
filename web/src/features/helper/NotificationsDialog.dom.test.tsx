import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost/" });
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
afterAll(() => GlobalRegistrator.unregister());
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { NotificationsDialog } = await import("./NotificationsDialog");

async function wait(ready: () => boolean) {
  for (let i = 0; i < 100 && !ready(); i++) await Bun.sleep(10);
  expect(ready()).toBe(true);
}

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
    await Bun.sleep(20);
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
    button("Who watches").click();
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
