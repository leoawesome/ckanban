import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("../features/looks/builtin", () => ({ BOARD_LOOK: { id: "board" }, BUILTIN_LOOKS: [] }));
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

const get = (selector: string) => document.querySelector<HTMLElement>(selector);
async function wait(ready: () => boolean) {
  for (let i = 0; i < 100 && !ready(); i++) await Bun.sleep(10);
  expect(ready()).toBe(true);
}

const name = () => get(".jn-name") as HTMLInputElement;
const type = (field: HTMLInputElement, value: string) => {
  field.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
};
const escape = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
const board = () => get(".profile-select .select-value")?.textContent;
const skipped = () => localStorage.getItem("ckanban.setupSkipped.east");
const hash = (slug: string) => {
  const oldURL = location.href;
  history.replaceState(null, "", "#/" + slug);
  window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: location.href }));
};
async function pickWest() {
  get(".profile-select button")!.click();
  await wait(() => !!get(".profile-menu .select-item"));
  [...document.querySelectorAll<HTMLElement>(".profile-menu .select-item")].find(el => el.textContent?.includes("west"))!.click();
}
async function visit(first: boolean, run: (ctx: {
  accept(): void; prompts: string[]; writes: string[]; finish(ok: boolean): void; reads: string[];
}) => Promise<void>) {
  history.replaceState(null, "", "#/east");
  localStorage.clear();
  const original = globalThis.fetch, confirm = window.confirm;
  const prompts: string[] = [], writes: string[] = [], reads: string[] = [];
  let accepted = false;
  window.confirm = (msg) => { prompts.push(String(msg)); return accepted; };
  let reply!: (r: Response) => void;
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href).pathname;
    if (init?.method && init.method !== "GET") {
      writes.push(init.method + " " + url);
      if (url.endsWith("/teammates/first") || url.endsWith("/huddle-presets"))
        return new Promise<Response>(resolve => { reply = resolve; });
      return Response.json({});
    }
    reads.push(url);
    if (url === "/api/profiles") return Response.json(["east", "west"].map(slug => ({ slug, name: slug, path: "/" + slug })));
    if (url.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
    if (url.endsWith("/teammates")) return Response.json({ needsFirst: first, teammates: [], default: null });
    if (url.endsWith("/teammate-gallery")) return Response.json({
      default: { provider: "codex", model: null, effort: null },
      ais: [{ id: "codex", ready: true, canRun: true, models: [], efforts: [] }],
      entries: [{ name: "engineer", prompt: "Build", about: "Build", mode: "tagged", workspace: "shared" }],
    });
    if (url === "/api/avatars") return Response.json({});
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    root.render(createElement(App));
    await wait(() => !!get('[title="New ticket (N)"]') && !!board());
    if (!first) await openFromTicket();
    await wait(() => !!name());
    await run({ accept() { accepted = true; }, prompts, writes, reads, finish(ok) {
      reply(ok ? Response.json({ needsFirst: false, teammates: [{ name: "codex", label: "Codex", isDefault: true, canWork: true }] })
        : Response.json({ error: "Failed on east" }, { status: 503 }));
    } });
  } finally {
    root.unmount();
    globalThis.fetch = original;
    window.confirm = confirm;
  }
}
async function openFromTicket() {
  if (!get(".new-ticket-modal")) get('[title="New ticket (N)"]')!.click();
  await wait(() => !!get(".who-empty"));
  get(".who-empty")!.click();
}
for (const first of [false, true]) {
  test(`cancel pending navigation keeps the ${first ? "first" : "additional"} draft through failure`, () =>
    visit(first, async ({ prompts, writes, finish }) => {
      const field = name();
      type(field, "Rowan");
      await wait(() => !!get(".jn-foot")?.textContent?.includes("Rowan"));
      get(".jn-foot .primary")!.click();
      await wait(() => writes.length === 1);
      hash("west");
      expect(prompts[0]).toContain("still in progress");
      expect(location.hash).toBe("#/east");
      finish(false);
      await wait(() => !!get(".jn .form-error"));
      expect(name() === field && field.value === "Rowan").toBe(true);
      expect(writes).toHaveLength(1);
      expect(skipped()).toBeNull();
    }));

  for (const menu of [false, true]) test(`${first ? "first" : "add"} setup guards ${menu ? "board picker" : "hash"} until discard`, () =>
    visit(first, async ({ accept, prompts, writes }) => {
      const field = name();
      type(field, "Rowan");
      await wait(() => !!get(".jn-foot")?.textContent?.includes("Rowan"));
      const leave = () => menu ? pickWest() : hash("west");
      await leave();
      await wait(() => prompts.length > 0 || board() === "west");
      expect(prompts.length).toBe(1);
      expect(location.hash).toBe("#/east");
      expect(board()).toBe("east");
      expect(name() === field && document.activeElement === field).toBe(true);
      expect(field.value).toBe("Rowan");
      expect(skipped()).toBeNull();
      expect(writes).toEqual([]);
      accept();
      await leave();
      await wait(() => board() === "west");
      expect(prompts.length).toBe(2);
      expect(field.isConnected).toBe(false);
    }));
}
test("successful Welcome then close blank first ticket never skips even with stale needsFirst", () =>
  visit(true, async ({ writes, finish }) => {
    get(".jn-foot .primary")!.click();
    await wait(() => writes.includes("POST /api/profiles/east/teammates/first"));
    finish(true);
    await wait(() => !!get(".jn-field input"));
    escape();
    await wait(() => !get(".jn-full"));
    expect(skipped()).toBeNull();
  }));

test("intentional skip still suppresses automatic setup", () => visit(true, async () => {
  escape();
  await wait(() => !name());
  expect(skipped()).toBe("1");
}));

test("first ticket draft stays protected during a board switch", () => visit(true, async ({ finish, writes, prompts }) => {
  get(".jn-foot .primary")!.click();
  await wait(() => writes.length > 0);
  finish(true);
  await wait(() => !!get(".jn-field input"));
  const field = get(".jn-field input") as HTMLInputElement;
  type(field, "Keep this");
  await wait(() => !(get(".jn-foot button[type=submit]") as HTMLButtonElement).disabled);
  await new Promise(requestAnimationFrame);
  hash("west");
  await wait(() => prompts.length > 0 || board() === "west");
  expect(prompts.length).toBe(1);
  expect(document.activeElement === field && field.value === "Keep this").toBe(true);
  expect(skipped()).toBeNull();
}));

for (const first of [false, true]) for (const back of [false, true]) for (const ok of [false, true])
  test(`late ${first ? "first" : "add"} Welcome ${ok ? "success" : "failure"} after ${back ? "return" : "switch"}`, () =>
    visit(first, async ({ accept, reads, writes, finish, prompts }) => {
      const old = name();
      get(".jn-foot .primary")!.click();
      await wait(() => writes.length === 1);
      accept();
      hash("west");
      await wait(() => board() === "west" && !old.isConnected);
      if (back) {
        if (first) await wait(() => !!name());
        hash("east");
        await wait(() => board() === "east");
      }
      if (!name() && (!first || back)) await openFromTicket();
      await wait(() => !!name());
      const current = name();
      type(current, "Later");
      await wait(() => !!get(".jn-foot")?.textContent?.includes("Later"));
      const count = () => reads.filter(p => p.endsWith("/teammates")).length;
      const before = count();
      finish(ok);
      if (!first && ok) await wait(() => writes.includes("POST /api/profiles/east/teammates/default"));
      await Bun.sleep(40);
      expect(current.isConnected && name() === current && current.value === "Later").toBe(true);
      expect(count()).toBe(before);
      expect(prompts.length).toBe(1);
      expect(writes).toEqual(first ? ["POST /api/profiles/east/teammates/first"] : [
        "POST /api/profiles/east/huddle-presets",
        ...(ok ? ["PUT /api/avatars/engineer", "POST /api/profiles/east/teammates/default"] : []),
      ]);
      expect(skipped()).toBeNull();
    }));

test("canceling a pushed board hash returns to the original setup history entry", async () => {
  const navigation = new EventTarget();
  Object.defineProperty(window, "navigation", { configurable: true, value: navigation });
  try {
    await visit(true, async ({ prompts }) => {
      const original = { ckLayers: ["setup"] };
      history.replaceState(original, "", location.href);
      const field = name();
      type(field, "Rowan");
      await wait(() => !!get(".jn-foot")?.textContent?.includes("Rowan"));
      const oldURL = location.href;
      history.pushState(null, "", "#/west");
      navigation.dispatchEvent(Object.assign(new Event("currententrychange"), { navigationType: "push", from: { url: oldURL } }));
      window.dispatchEvent(new PopStateEvent("popstate"));
      window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: location.href }));
      expect(prompts.length).toBe(1);
      await wait(() => history.state?.ckLayers?.[0] === "setup");
      expect(location.hash).toBe("#/east");
      expect(document.activeElement === field).toBe(true);
    });
  } finally {
    Reflect.deleteProperty(window, "navigation");
  }
});
