import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { PhoneAccessDialog } = await import("./PhoneAccessDialog");

const originalFetch = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  globalThis.fetch = originalFetch;
});

const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const click = async (selector: string) => act(async () => { get(selector).click(); });
const web = '[role=tab]:last-child';
const tail = '[role=tab]:first-child';
const close = '.modal-head [aria-label=Close]';
const cancel = '.confirm-actions button';
const discard = '.confirm-actions .danger';
const host = '[inputmode=url]';
const emails = '[inputmode=email]';
const input = (s: string) => get(s) as HTMLInputElement;
async function type(s: string, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(s), value);
    input(s).dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function open(enabled = false, keySaved = true, extra = {}, remote?: Promise<Response>) {
  const saved = { enabled, keySaved, hostname: "old.example.com", allowedEmails: ["old@example.com"],
    connected: false, stages: keySaved ? [] : [{ id: "key", state: "needsYou" }], keyUrl: "", ...extra };
  const posts: string[] = [];
  let answer = async () => Response.json(saved);
  globalThis.fetch = (async (url, options) => {
    if (options?.method === "POST") posts.push(String(url));
    if (remote && String(url).endsWith("/remote")) return remote;
    return String(url).includes("/cloudflare") ? answer() : Response.json({ enabled: false, local: true });
  }) as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(PhoneAccessDialog, { onClose: () => root.render(null) })));
  await click(web);
  return { posts, saved, respond: (fn: typeof answer) => { answer = fn; } };
}

test("exact edits including empty fields survive tabs, cancelled close and discard until reopen", async () => {
  const { posts } = await open();
  await type(host, "");
  await type(emails, "  a@example.com; b@example.com ");
  for (let i = 0; i < 2; i++) {
    await click(tail);
    await click(web);
    expect(input(host).value).toBe("");
    expect(input(emails).value).toBe("  a@example.com; b@example.com ");
  }
  await click(tail);
  await click(close);
  expect(get(discard)).toBeTruthy();
  await click(cancel);
  await click(web);
  expect(input(host).value).toBe("");
  await click(close);
  await click(discard);
  expect(get(".modal")).toBeNull();
  expect(posts).toHaveLength(0);
  act(() => root.unmount());
  await open();
  expect(input(host).value).toBe("old.example.com");
  await click(close);
  expect(get(".modal")).toBeNull();
});

test("private field requires discard before leaving, and never returns", async () => {
  const { posts } = await open(false, false);
  const field = "input[type=password]";
  await type(field, "fixture");
  await click(tail);
  expect(get(discard)).toBeTruthy();
  await click(cancel);
  expect(input(field).value.length).toBeGreaterThan(0);
  await click(tail);
  await click(discard);
  expect(get(field)).toBeNull();
  await click(web);
  expect(input(field).value).toBe("");
  expect(posts).toHaveLength(0);
});

test("pending email save survives switching, failure retains edits and success clears them", async () => {
  const { posts, respond, saved } = await open(true);
  await click(".pa-kv-row button");
  await type(emails, "new@example.com");
  const pending = Promise.withResolvers<Response>();
  respond(() => pending.promise);
  await click(".pa-edit .primary");
  await click(tail);
  await click(web);
  expect(input(emails)?.disabled).toBe(true);
  await act(async () => pending.resolve(Response.json({ error: "Failed" }, { status: 400 })));
  expect(input(emails).value).toBe("new@example.com");
  await click(close);
  await click(cancel);
  respond(async () => Response.json({ ...saved, allowedEmails: ["new@example.com"] }));
  await click(".pa-edit .primary");
  expect(posts).toHaveLength(2);
  expect(get(".pa-kv-row").textContent).toContain("new@example.com");
  await click(close);
  expect(get(".modal")).toBeNull();
});

test("refresh preserves cleared list only for the same target", async () => {
  const { saved, respond } = await open(true);
  await click(".pa-kv-row button");
  await type(emails, "");
  respond(async () => Response.json({ ...saved, allowedEmails: ["fresh@example.com"] }));
  await click(".pa-actions .primary");
  expect(input(emails).value).toBe("");
  respond(async () => Response.json({ ...saved, hostname: "other.example.com" }));
  await click(".pa-actions .primary");
  expect(get(emails)).toBeNull();
});

test("only explicit setup posts and success while away replaces the draft", async () => {
  const { saved, posts, respond } = await open();
  await type(host, " https://new.example.com/ ");
  const pending = Promise.withResolvers<Response>();
  respond(() => pending.promise);
  await click(".pa-actions .primary");
  await click(tail);
  await act(async () => pending.resolve(Response.json({ ...saved, hostname: "new.example.com" })));
  await click(web);
  expect(input(host).value).toBe("new.example.com");
  expect(posts).toHaveLength(1);
  expect(posts[0]).toEndWith("/setup");
  await click(close);
  expect(get(".modal")).toBeNull();
});

test("cancel in the list restores saved values without a write", async () => {
  const { posts } = await open(true);
  await click(".pa-kv-row button");
  await type(emails, "");
  await click(tail);
  await click(web);
  await click(".pa-edit button");
  await click(".pa-kv-row button");
  expect(input(emails).value).toBe("old@example.com");
  await click(close);
  expect(get(".modal")).toBeNull();
  expect(posts).toHaveLength(0);
});

test("keyboard selection focuses the new tab immediately", async () => {
  await open();
  const frame = globalThis.requestAnimationFrame;
  // Background frames can be delayed even as more key events arrive.
  globalThis.requestAnimationFrame = () => 0;
  try {
    get(web).focus();
    await act(async () => {
      get(web).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(document.activeElement === get(tail)).toBe(true);
  } finally {
    globalThis.requestAnimationFrame = frame;
  }
});

test("a newer allowed list blocks replacement until both lists are reviewed", async () => {
  const { saved, respond, posts } = await open(true);
  await click(".pa-kv-row button");
  const draft = "old@example.com; new@example.com";
  await type(emails, draft);
  await click(tail);
  await click(web);
  respond(async () => Response.json({ ...saved, allowedEmails: ["current@example.com"] }));
  await click(".pa-actions .primary");
  await click(".pa-edit .primary");
  expect(posts).toHaveLength(0);
  expect(input(emails).value).toBe(draft);
  expect(get(".pa-edit [role=alert]").textContent).toContain("current@example.com");
  await type(emails, "current@example.com, new@example.com");
  expect(input(".pa-edit .primary").disabled).toBe(true);
  await click(".pa-edit [role=alert] button");
  await click(".pa-edit .primary");
  expect(posts).toHaveLength(1);
});

test("failed Undo retains private input and successful Undo clears it", async () => {
  const { saved, respond } = await open(false, false, { stage: "domain" });
  const field = "input[type=password]";
  await type(field, "fixture");
  respond(async () => Response.json({ error: "failed" }, { status: 400 }));
  await click(".pa-actions button");
  await click(discard);
  expect(input(field).value.length > 0).toBe(true);
  respond(async () => Response.json({ ...saved, stage: null, hostname: null }));
  await click(".pa-actions button");
  await click(discard);
  expect(input(field).value.length).toBe(0);
  await click(tail);
  expect(get(discard)).toBeNull();
});

test("tunnel recovery is not a change of target", async () => {
  const { saved, respond } = await open(true, true, { tunnel: "down" });
  await click(".pa-kv-row button");
  await type(emails, "draft@example.com");
  respond(async () => Response.json({ ...saved, tunnel: "healthy", connected: true }));
  await click(".pa-actions .primary");
  expect(input(emails)?.value).toBe("draft@example.com");
});

test("only a positive local result allows editing even after switching tabs", async () => {
  const pending = Promise.withResolvers<Response>();
  const { posts } = await open(true, true, {}, pending.promise);
  const exposed = !!get(".pa-kv-row button");
  if (exposed) await click(".pa-kv-row button");
  await click(tail);
  await act(async () => pending.resolve(Response.json({ local: false, enabled: false })));
  await click(web);
  if (get(".pa-edit .primary")) await click(".pa-edit .primary");
  expect(posts).toHaveLength(0);
  expect(exposed).toBe(false);
  expect(get(emails)).toBeNull();
});

test("choosing the current list drops the conflicting edit without a write", async () => {
  const { saved, respond, posts } = await open(true);
  await click(".pa-kv-row button");
  await type(emails, "mine@example.com");
  respond(async () => Response.json({ ...saved, allowedEmails: ["current@example.com"] }));
  await click(".pa-actions .primary");
  await click(tail);
  await click(web);
  await click(".pa-edit [role=alert] button:last-child");
  expect(input(emails).value).toBe("current@example.com");
  await click(close);
  expect(get(".modal")).toBeNull();
  expect(posts).toHaveLength(0);
});
