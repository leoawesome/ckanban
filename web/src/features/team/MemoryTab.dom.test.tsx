import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { MemoryView } from "../../lib/api";

GlobalRegistrator.register({ width: 390, height: 844 });
afterAll(() => GlobalRegistrator.unregister());
const { MemoryLines } = await import("./MemoryTab");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");

test("phone memory keeps a separate source action only for linked corrections with a handler", async () => {
  const style = document.createElement("style");
  style.textContent = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
  document.head.append(style);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const view = { cap: 1, lines: [
    { id: "1", text: "Note", source: { kind: "user" } },
    { id: "2", text: "Older correction", source: { kind: "ticket", ticket: "t_old" } },
  ] } as MemoryView;
  const render = (onOpenTicket?: (id: string) => void) => flushSync(() => root.render(
    <MemoryLines slug="sample" name="_all" view={view} onChanged={() => {}} onOpenTicket={onOpenTicket} />
  ));
  try {
    render();
    expect(host.querySelector(".tp-mline-src")).toBeNull();
    const opened: string[] = [];
    render(id => opened.push(id));
    const links = host.querySelectorAll<HTMLButtonElement>(".tp-mline-src");
    expect(links.length).toBe(1);
    const button = links[0]!;
    expect(getComputedStyle(button).display).not.toBe("none");
    expect(getComputedStyle(button).gridRow).toBe("2");
    button.click();
    expect(opened).toEqual(["t_old"]);
    expect(host.querySelector("[role=dialog]")).toBeNull();
  } finally {
    root.unmount();
    host.remove();
    style.remove();
  }
});

test("the individual memory sheet stays in phone history but yields to its source ticket", async () => {
  const { Modal } = await import("../../components/Modal");
  const { keptLayers } = await import("../../app/backEntry");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (covered: boolean) => flushSync(() => root.render(
    <Modal title="Memory" onClose={() => {}} covered={covered}>Correction</Modal>
  ));
  try {
    render(false);
    const overlay = host.querySelector<HTMLElement>(".modal-overlay")!;
    expect(keptLayers(history.state)).toHaveLength(1);
    render(true);
    expect(overlay.hidden).toBe(true);
    render(false);
    expect(host.querySelector(".modal-overlay")).toBe(overlay);
    expect(overlay.hidden).toBe(false);
  } finally {
    root.unmount();
    host.remove();
  }
});

const settle = async () => { await Bun.sleep(20); };
const retries = () => [...document.querySelectorAll<HTMLButtonElement>(".load-banner button")];
const line = (text: string) => ({ lines: [{ id: text, text, source: { kind: "user" } }], cap: 5 });

test("Memory keeps early failures across tabs and retries shared lines and owners independently", async () => {
  const { TeamTab } = await import("./Team");
  const source = globalThis.EventSource;
  globalThis.EventSource = class extends EventTarget { close() {} } as unknown as typeof EventSource;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const original = globalThis.fetch;
  const calls: string[] = [];
  let ok = false;
  globalThis.fetch = (async (url: string) => {
    if (/\/(memory|teammates)$/.test(url)) {
      calls.push(url);
      if (!ok) return Response.json({ error: "Offline" }, { status: 400 });
      return Response.json(url.endsWith("memory") ? { lines: [] } : { teammates: [
        { name: "alex", learned: 2, runsOn: { ai: "codex" } }
      ] });
    }
    return Response.json(url.endsWith("learned") ? { saved: [], cleaned: [], watching: [] } : []);
  }) as typeof fetch;
  const tab = async (name: string) => {
    [...host.querySelectorAll("button")].find(b => b.textContent === name)!.click();
    await settle();
  };
  try {
    localStorage.setItem("ckanban.team.view", "teammates");
    flushSync(() => root.render(<TeamTab slug="sample" boardName="Sample" active openTicket={null} onStartHuddle={() => {}} />));
    await settle();
    await tab("Memory");
    expect(retries()).toHaveLength(2);
    await tab("Teammates");
    await tab("Memory");
    expect(host.textContent).not.toContain("Nobody has learned");
    calls.length = 0;
    retries()[1]!.click();
    await settle();
    expect(retries()).toHaveLength(2);
    ok = true;
    retries()[1]!.click();
    await settle();
    expect(host.textContent).toContain("@alex");
    retries()[0]!.click();
    await settle();
    expect(calls).toEqual(["teammates", "teammates", "memory"].map(path => "/api/profiles/sample/" + path));
    expect(retries()).toHaveLength(0);
    expect(host.textContent).toContain("Nothing yet");
    ok = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(host.textContent).toContain("@alex");
    expect(retries()).toHaveLength(1);
  } finally {
    root.unmount();
    host.remove();
    globalThis.fetch = original;
    globalThis.EventSource = source;
    localStorage.removeItem("ckanban.team.view");
  }
});

test("personal Retry follows board and handle and ignores late or closed sheets", async () => {
  const { MemorySheet } = await import("./MemoryTab");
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
    <MemorySheet slug={slug} name={name} onClose={() => {}} />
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
  const { useMemory } = await import("./MemoryTab");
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
