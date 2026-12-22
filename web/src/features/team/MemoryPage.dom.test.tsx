import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ width: 390, height: 844 });
afterAll(() => GlobalRegistrator.unregister());
const { MemoryPage } = await import("./MemoryPage");
const { undoLatest } = await import("../../components/toast");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");

const settle = async () => { await Bun.sleep(20); };
const retries = () => [...document.querySelectorAll<HTMLButtonElement>(".load-banner button")];
const line = (text: string) => ({ lines: [{ id: text, text, source: { kind: "user" } }], cap: 5 });

type Answer = (url: string, method: string, body: any) => unknown;
const USER = { kind: "user", by: "you", ticket: null, huddle: null };

/** The page over a stand-in server; what it was asked to change is in `writes`. */
async function page(answer: Answer, props: Partial<Parameters<typeof MemoryPage>[0]> = {}) {
  const originals = [globalThis.fetch, globalThis.EventSource] as const;
  const writes: string[] = [];
  globalThis.EventSource = class extends EventTarget { close() {} } as unknown as typeof EventSource;
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = path.replace("/api/profiles/sample/", ""), method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    // The teammate's own page is read with an empty POST.
    if (method !== "GET" && !(url.startsWith("bot-homes") && !Object.keys(body ?? {}).length)) writes.push([method, url, body?.text ?? ""].join(" ").trim());
    const v = answer(url, method, body);
    return v instanceof Response ? v : Response.json(v ?? {});
  }) as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const show = (more: typeof props = {}) => flushSync(() => root.render(<MemoryPage slug="sample" {...props} {...more} />));
  show();
  await settle();
  const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes(name))!;
  return {
    host, writes, show, button,
    click: async (name: string) => { button(name).click(); await settle(); },
    type: async (selector: string, value: string) => {
      const el = document.querySelector<HTMLTextAreaElement>(selector)!;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
    },
    close: () => {
      root.unmount();
      host.remove();
      [globalThis.fetch, globalThis.EventSource] = originals;
    },
  };
}
const learned = (over = {}) => ({ newCount: 0, saved: [], cleaned: [], watching: [], ...over });
const lines = (...all: object[]) => ({ cap: 30, maxLength: 600, lines: all.map((l, i) => ({ id: String(i + 1), scope: "board", source: USER, date: null, withUser: false, ...l })) });

test("Every teammate: lines by board, the limit per group, the ticket only where there is one, and Find", async () => {
  const opened: string[] = [];
  const p = await page(url => url === "memory" ? { ...lines({ text: "Older correction", source: { ...USER, kind: "ticket", ticket: "t_old" } }, { text: "Too many" }, { text: "Everywhere", scope: "all", withUser: true }), cap: 1 }
    : url === "teammates" ? { teammates: [] } : learned(), { onOpenTicket: id => opened.push(id) });
  try {
    expect([...p.host.querySelectorAll(".tp-sec h3")].map(h => h.textContent)).toEqual(["This board", "All boards"]);
    expect([...p.host.querySelectorAll(".mem-line.past .mem-t")].map(l => l.textContent)).toEqual(["Too many"]);
    expect(p.button("Everywhere").textContent).toContain("Only when you’re there");
    await p.click("Too many");
    expect(p.button("Open the ticket")).toBeUndefined();
    await p.click("Older correction");
    await p.click("Open the ticket");
    expect(opened).toEqual(["t_old"]);
    await p.type(".mem-find", "every");
    expect([...p.host.querySelectorAll(".mem-t")].map(l => l.textContent)).toEqual(["Everywhere"]);
  } finally { p.close(); }
});

test("a line can be added, edited, forgotten and brought back with Undo", async () => {
  let view = lines({ text: "First" });
  const p = await page((url, method, body) => {
    if (url === "teammates") return { teammates: [] };
    if (!url.startsWith("memory")) return learned();
    const id = url.split("/")[2];
    if (method === "POST") view = { ...view, lines: [...view.lines, { ...view.lines[0], source: USER, ...body, id: "new" + view.lines.length }] } as typeof view;
    if (method === "PUT") view = { ...view, lines: view.lines.map(l => l.id === id ? { ...l, ...body } : l) };
    if (method === "DELETE") {
      const gone = view.lines.find(l => l.id === id);
      view = { ...view, lines: view.lines.filter(l => l.id !== id) };
      return gone;
    }
    return view;
  });
  const shown = () => [...p.host.querySelectorAll(".mem-t")].map(l => l.textContent);
  try {
    await p.click("Add a line");
    await p.type("#tp-line", "Second");
    [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find(b => b.textContent === "Add")!.click();
    await settle();
    expect(shown()).toEqual(["First", "Second"]);
    await p.click("Second");
    await p.click("Edit");
    await p.type("#tp-line", "Third");
    await p.click("Save");
    expect(shown()).toEqual(["First", "Third"]);
    await p.click("Forget");
    expect(shown()).toEqual(["First"]);
    expect(undoLatest()).toBe(true);
    await settle();
    expect(shown()).toEqual(["First", "Third"]);
    expect(p.writes).toEqual(["POST memory/_all Second", "PUT memory/_all/new1 Third", "DELETE memory/_all/new1", "POST memory/_all Third"]);
  } finally { p.close(); }
});

test("a teammate's button shows its notes; an unsaved one asks before another view opens", async () => {
  const note = (text: string) => ({ text, revision: 1 });
  const home = { snapshot: { memory: note("Likes tea"), boardMemory: note("Lands on main"), soul: note(""), boardSoul: note("") } };
  const dirty: boolean[] = [];
  const p = await page((url, _method, body) => {
    if (url.endsWith("/edit")) { home.snapshot.memory = { text: body.text, revision: 2 }; return {}; }
    return url === "teammates" ? { teammates: [{ name: "b1", botId: "b1", handle: "pip", learned: 0, runsOn: { ai: "codex" } }] }
      : url === "memory" ? lines() : url.startsWith("bot-homes") ? home : learned();
  }, { request: { at: "@b1", n: 1 }, onDirty: v => dirty.push(v) });
  try {
    expect(p.host.querySelector(".tp-title")!.textContent).toBe("Only @pip knows");
    expect(p.host.textContent).toContain("Likes tea");
    expect(p.host.textContent).toContain("Lands on main");
    await p.click("Edit");
    await p.type(".mem-note textarea", "Likes coffee");
    expect(dirty.at(-1)).toBe(true);
    await p.click("Seen once");
    expect(document.body.textContent).toContain("Discard changes?");
    expect(p.host.querySelector(".tp-title")!.textContent).toBe("Only @pip knows");
    document.querySelector<HTMLButtonElement>(".confirm .ghost")!.click();
    await settle();
    [...p.host.querySelectorAll("button")].find(b => b.textContent === "Save")!.click();
    await settle();
    expect(p.writes.filter(w => w.includes("/edit"))).toEqual(["POST bot-homes/b1/edit Likes coffee"]);
    expect(p.host.textContent).toContain("Likes coffee");
    expect(dirty.at(-1)).toBe(false);
    await p.click("Seen once");
    expect(p.host.querySelector(".tp-title")!.textContent).toBe("Seen once");
  } finally { p.close(); }
});

test("the new-lesson count stays until Recent changes is opened", async () => {
  let count = 2;
  const p = await page((url) => {
    if (url === "learned/seen") count = 0;
    return url === "teammates" ? { teammates: [] } : url === "memory" ? lines() : learned({ newCount: count });
  });
  try {
    expect(p.button("Recent changes").textContent).toBe("Recent changes2 new");
    await p.click("Seen once");
    expect(count).toBe(2);
    await p.click("Recent changes");
    expect(p.button("Recent changes").textContent).toBe("Recent changes");
    expect(p.writes).toEqual(["POST learned/seen"]);
  } finally { p.close(); }
});

test("Memory retries what everyone knows and who is here on their own", async () => {
  let ok = false;
  const p = await page((url) => (url === "teammates" || url === "memory") && !ok ? Response.json({ error: "Offline" }, { status: 400 })
    : url === "teammates" ? { teammates: [{ name: "alex", learned: 2, runsOn: { ai: "codex" } }] } : url === "memory" ? lines() : learned());
  try {
    expect(retries()).toHaveLength(2);
    retries()[0]!.click();
    await settle();
    expect(retries()).toHaveLength(2);
    ok = true;
    for (const b of retries()) b.click();
    await settle();
    expect(retries()).toHaveLength(0);
    expect(p.button("@alex")).toBeTruthy();
    expect(p.host.textContent).toContain("Nothing yet");
  } finally { p.close(); }
});

test("personal Retry follows board and handle and ignores late or closed views", async () => {
  const { MateLines } = await import("./MemoryPage");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const original = globalThis.fetch;
  const pending: ((r: Response) => void)[] = [];
  const calls: string[] = [];
  globalThis.fetch = ((url: string) => {
    calls.push(url);
    return new Promise<Response>(resolve => pending.push(resolve));
  }) as typeof fetch;
  const show = (slug: string, name: string) => flushSync(() => root.render(
    <MateLines slug={slug} name={name} />
  ));
  try {
    show("a", "alex");
    show("b", "alex");
    pending[1]!(Response.json({ error: "Failed" }, { status: 400 }));
    await settle();
    expect(host.textContent).not.toContain("Loading");
    retries()[0]!.click();
    await settle();
    expect(calls[2]).toBe("/api/profiles/b/memory/alex");
    pending[2]!(Response.json(line("current")));
    pending[0]!(Response.json(line("obsolete")));
    await settle();
    expect(host.textContent).toContain("current");
    expect(retries()).toHaveLength(0);
    show("b", "sam");
    expect(host.textContent).not.toContain("current");
    show("b", "lee");
    flushSync(() => root.render(null));
    show("b", "lee");
    for (const i of [5, 4, 3]) pending[i]!(Response.json(i === 5 ? { lines: [] } : line("late")));
    await settle();
    expect(host.textContent).toContain("Nothing yet");
    expect(host.textContent).not.toContain("late");
  } finally {
    root.unmount();
    host.remove();
    globalThis.fetch = original;
  }
});

test("shared refresh retains rows and failures only on the same board", async () => {
  const { useMemory } = await import("./MemoryPage");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const original = globalThis.fetch;
  const pending: ((r: Response) => void)[] = [];
  globalThis.fetch = (() => new Promise<Response>(resolve => pending.push(resolve))) as typeof fetch;
  function Shared({ slug }: { slug: string }) {
    const { view, error, load } = useMemory(slug);
    return <button onClick={() => void load()}>{view?.lines[0]?.text}{error}</button>;
  }
  const render = (slug: string) => flushSync(() => root.render(<Shared slug={slug} />));
  try {
    render("a");
    pending[0]!(Response.json(line("first")));
    await settle();
    host.querySelector("button")!.click();
    pending[1]!(Response.json({ error: "Unavailable" }, { status: 400 }));
    await settle();
    expect(host.textContent).toBe("firstUnavailable");
    host.querySelector("button")!.click();
    expect(host.textContent).toBe("firstUnavailable");
    render("b");
    expect(host.textContent).toBe("");
    pending[3]!(Response.json(line("second")));
    pending[2]!(Response.json(line("late")));
    await settle();
    expect(host.textContent).toBe("second");
  } finally {
    root.unmount();
    host.remove();
    globalThis.fetch = original;
  }
});
