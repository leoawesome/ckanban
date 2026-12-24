import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import type { Profile } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost/" });
globalThis.EventSource = class extends EventTarget {} as unknown as typeof EventSource;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SnippetsDialog } = await import("./SnippetsDialog");
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  globalThis.fetch = original;
});
afterAll(() => GlobalRegistrator.unregister());

const field = () => document.querySelector("textarea")!;
const button = (name: string) => Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim().startsWith(name))!;
const click = (name: string) => act(() => { button(name).click(); });
function type(value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), value);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const render = (slug: string) => act(async () => root.render(createElement(SnippetsDialog, {
  profile: { slug, name: slug } as Profile, onClose: () => root.render(null),
})));

async function open(slug: string) {
  const writes: { target: string; data: { text: string }; finish: (response: Response) => void }[] = [];
  const rows = ["red", "blue"].map(id => ({ id, name: id, scope: "global", text: id }));
  let gets = 0;
  globalThis.fetch = (async (url, options) => {
    if (options?.method === "GET") return ++gets === 1 ? Response.json(rows) : Response.json({}, { status: 503 });
    return new Promise<Response>(finish => writes.push({
      target: options?.method + " " + url, data: JSON.parse(String(options?.body)), finish,
    }));
  }) as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await render(slug);
  const accept = (id = "red") => act(async () => {
    const request = writes[writes.length - 1];
    request.finish(Response.json({ ...request.data, id }));
  });
  return { writes, accept };
}

test("a delayed update preserves typing and Revert uses the accepted text", async () => {
  const { accept } = await open("update");
  type("first");
  click("Save");
  type("second edit");
  await accept();
  expect(field().value).toBe("second edit");
  expect(button("Save").disabled).toBe(false);
  click("Revert");
  expect(field().value).toBe("first");
});

test("create once, then patch the returned id even when refresh fails", async () => {
  const { writes, accept } = await open("create");
  click("New snippet");
  const name = document.querySelector("input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "@green");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  type("first");
  const enter = (repeat = false) => field().dispatchEvent(new KeyboardEvent("keydown", {
    key: "Enter", ctrlKey: true, repeat, bubbles: true, cancelable: true,
  }));
  act(() => { button("Create").click(); button("Create").click(); enter(); });
  type("later");
  await accept("green-id");
  expect(name.value).toBe("green");
  expect(field().value).toBe("later");
  act(() => { enter(true); });
  expect(writes).toHaveLength(1);
  click("Save");
  expect(writes.map(w => w.target)).toEqual(["POST /api/snippets", "PATCH /api/snippets/green-id"]);
  expect(writes[1].data).toEqual({ name: "green", scope: "global", text: "later" });
  await accept("green-id");
  expect(button("Save").disabled).toBe(true);
});

test("discard and return to the same row starts a separate edit", async () => {
  const { accept } = await open("switch");
  type("first");
  click("Save");
  click("@blue");
  click("Cancel");
  expect(field().value).toBe("first");
  click("@blue");
  click("Discard");
  expect(field().value).toBe("blue");
  click("@red");
  type("returned");
  await accept();
  expect(field().value).toBe("returned");
  click("Revert");
  expect(field().value).toBe("first");
});

test("failure keeps later typing for retry and late errors stay out of New", async () => {
  const { writes } = await open("retry");
  type("first");
  click("Save");
  type("later");
  const fail = (i: number) => act(async () => writes[i].finish(Response.json({ error: "offline" }, { status: 503 })));
  await fail(0);
  expect(document.body.textContent).toContain("offline");
  click("Save");
  expect(writes.map(w => w.data.text)).toEqual(["first", "later"]);
  click("New snippet");
  click("Discard");
  type("new draft");
  await fail(1);
  expect(document.body.textContent).not.toContain("offline");
  expect(field().value).toBe("new draft");
});

test("switching boards isolates late success even with the same snippet id", async () => {
  const { accept, writes } = await open("alpha");
  type("alpha change");
  click("Save");
  const fetchAlpha = globalThis.fetch;
  globalThis.fetch = (async (url, options) => String(url).endsWith("profile=beta")
    ? Response.json([{ id: "red", name: "red", scope: "beta", text: "beta" }])
    : fetchAlpha(url, options)) as typeof fetch;
  await render("beta");
  expect(field().value).toBe("beta");
  type("beta draft");
  await accept();
  expect(field().value).toBe("beta draft");
  click("Revert");
  expect(field().value).toBe("alpha change");
  expect(writes).toHaveLength(1);
});

test("returning to a pending rename and scope change keeps both on the next text save", async () => {
  const { writes, accept } = await open("private");
  const name = document.querySelector("input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "renamed");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  click("All boards");
  act(() => { document.querySelectorAll<HTMLElement>('[role="option"]')[1].click(); });
  type("accepted");
  click("Save");
  expect(writes[0].data).toEqual({ name: "renamed", scope: "private", text: "accepted" });
  click("@blue");
  click("Discard");
  click("@red");
  type("new text");
  await accept();
  click("Save");
  expect(writes[1].data).toEqual({ name: "renamed", scope: "private", text: "new text" });
  await accept();
});

test("reopening during a write prevents reversed replies and retains the next edit", async () => {
  const { writes, accept } = await open("reopen");
  type("A");
  click("Save");
  act(() => root.render(null));
  await render("reopen");
  type("B");
  act(() => { field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })); });
  expect(writes).toHaveLength(1);
  await accept();
  expect(field().value).toBe("B");
  click("Save");
  await accept();
  act(() => root.render(null));
  await render("reopen");
  expect(field().value).toBe("B");
});

test("an initial read on another board cannot restore a global row after narrowing", async () => {
  const { writes } = await open("narrow");
  click("All boards");
  act(() => { document.querySelectorAll<HTMLElement>('[role="option"]')[1].click(); });
  click("Save");
  let finish!: (r: Response) => void;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url, options) => String(url).endsWith("profile=other")
    ? new Promise<Response>(resolve => { finish = resolve; })
    : originalFetch(url, options)) as typeof fetch;
  await render("other");
  await act(async () => writes[0].finish(Response.json({ ...writes[0].data, id: "red" })));
  await act(async () => finish(Response.json(["red", "blue"].map(id => ({ id, name: id, text: id, scope: "global" })))));
  expect(field().value).toBe("blue");
  expect(button("@red")).toBeUndefined();
});

test("blue stays writable while red saves and older reads cannot undo newer ones", async () => {
  const { writes } = await open("order");
  type("A");
  click("Save");
  click("@blue");
  click("Discard");
  type("B");
  click("Save");
  expect(writes.map(w => w.target)).toEqual(["PATCH /api/snippets/red", "PATCH /api/snippets/blue"]);
  const reads: ((response: Response) => void)[] = [];
  globalThis.fetch = (() => new Promise<Response>(resolve => reads.push(resolve))) as typeof fetch;
  await act(async () => writes[1].finish(Response.json({ ...writes[1].data, id: "blue" })));
  await act(async () => writes[0].finish(Response.json({ ...writes[0].data, id: "red" })));
  expect(reads).toHaveLength(2);
  const list = (text: string) => Response.json([{ ...writes[0].data, id: "red" }, { ...writes[1].data, id: "blue", text }]);
  await act(async () => reads[1](list("B")));
  await act(async () => reads[0](list("stale")));
  expect(field().value).toBe("B");
  click("@red");
  expect(field().value).toBe("A");
});

for (const edited of [true, false]) {
  test(`scope loss after the second board loads with a ${edited ? "dirty" : "clean"} editor`, async () => {
    const alpha = edited ? "source" : "clean-source";
    const beta = edited ? "destination" : "clean-destination";
    const { writes, accept } = await open(alpha);
    click("All boards");
    act(() => { document.querySelectorAll<HTMLElement>('[role="option"]')[1].click(); });
    type("private alpha text");
    click("Save");
    act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click(); });
    click("Discard");
    const fetchAlpha = globalThis.fetch;
    globalThis.fetch = (async (url, options) => String(url).endsWith("profile=" + beta)
      ? Response.json(["red", "blue"].map(id => ({ id, name: id, scope: "global", text: id })))
      : fetchAlpha(url, options)) as typeof fetch;
    await render(beta);
    click("@red");
    if (edited) type("beta draft");
    await accept();
    expect(field().value).toBe(edited ? "beta draft" : "blue");
    expect(document.body.textContent).not.toContain("private alpha text");
    expect(button("@red")).toBeUndefined();
    if (edited) {
      expect(field().readOnly).toBe(true);
      expect(button("Revert")).toBeUndefined();
      expect(button("Create")).toBeUndefined();
      expect(button("Save")).toBeUndefined();
      act(() => {
        field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
        field().form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      click("@blue");
      click("Cancel");
      expect(field().value).toBe("beta draft");
      click("@blue");
      click("Discard");
      expect(field().value).toBe("blue");
    }
    expect(writes.map(w => w.target)).toEqual(["PATCH /api/snippets/red"]);
  });
}

test("a saved snippet says Saved once the board has it, not while it saves or when it fails", async () => {
  const { writes, accept } = await open("note");
  const shown = () => document.querySelector(".saved-note")?.textContent;
  expect(shown()).toBe("");
  type("first");
  click("Save");
  expect(shown()).toBe("");
  await accept();
  expect(shown()).toBe("✓ Saved");
  type("second");
  expect(shown()).toBe("");
  click("Save");
  await act(async () => writes.at(-1)!.finish(Response.json({ error: "no" }, { status: 500 })));
  expect(shown()).toBe("");
});
