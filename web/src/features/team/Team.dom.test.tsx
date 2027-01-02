import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ width: 390, height: 844 });
afterAll(() => GlobalRegistrator.unregister());
const { TeamPage } = await import("./Team");
const { PageTakesBack } = await import("../../components/Modal");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { settled } = await import("../../lib/pageWait");

for (const scenario of ["narrow", "clean", "removed", "scope", "save", "rename", "late", "board", "wide", "wideClean", "choice", "loading", "replacement", "override", "older", "face", "partial", "faceRetry", "savedFace"]) test("Team refresh: " + scenario, async () => {
  window.happyDOM.setInnerWidth(scenario.startsWith("wide") || scenario === "choice" ? 1280 : scenario === "narrow" ? 740 : 390);
  const observer = globalThis.ResizeObserver;
  if (scenario === "narrow") globalThis.ResizeObserver = class extends observer {
    constructor(private notify: ResizeObserverCallback) { super(notify); }
    observe(target: Element) { this.notify([{ target, contentRect: { width: 692 } } as ResizeObserverEntry], this); }
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const original = globalThis.fetch;
  const source = globalThis.EventSource;
  globalThis.EventSource = class extends EventTarget { close() {} } as unknown as typeof EventSource;
  let teammates = Array.from({ length: 17 }, (_, i) => ({
    editTarget: scenario === "older" ? undefined : "first", version: "v1", shared: false, isDefault: i === 0, label: (i < 15 ? "Zeta " : "Alex ") + i, scope: "board", prompt: "Instructions " + i, name: i < 15 ? "zeta-" + i : "alex-" + i, canWork: true, does: "Checks changes",
    runsOn: { ai: "codex" }, counts: { desks: 1, visiting: 0, meetings: 0, tasks: 0, needsYou: 0 }
  }));
  const writes: string[] = [];
  const targets: string[] = [];
  let failed = false;
  let loading = false;
  const delay = Promise.withResolvers<void>();
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== "GET") {
      const body = JSON.parse(String(init.body));
      targets.push(body.editTarget);
      writes.push([init.method, url, body.name ?? body.does, body.scope].join(" "));
      if ((scenario === "partial" && writes.length === 2 || scenario === "savedFace" && writes.length === 3) && init.method === "PUT") return Response.json({ error: "Save failed" }, { status: 500 });
      if (scenario === "faceRetry" && url.includes("/avatars/") && writes.length === 2) return Response.json({ error: "Face failed" }, { status: 500 });
      if (scenario === "save") {
        teammates = teammates.map(m => m.name === "zeta-9" ? { ...m, editTarget: "saved" } : m);
        await delay.promise;
      }
      if (url.endsWith("/rename")) {
        if (scenario === "late") await delay.promise;
        teammates = teammates.map(m => m.name === "zeta-9" ? { ...m, name: body.name, editTarget: "second" } : m);
        await delay.promise;
        return Response.json({ editTarget: "second" });
      }
    }
    if (loading && url.endsWith("teammates")) {
      await delay.promise;
      return Response.json({ teammates: [] });
    }
    if (failed && url.endsWith("teammates")) throw new Error("offline");
    return Response.json(url.endsWith("teammates") ? { teammates }
    : { rules: [], facts: [], claude: [], changes: [], places: [], teammates: {}, templates: {} });
  }) as unknown as typeof fetch;
  const settle = () => settled(25);
  const render = async (slug: string) => {
    flushSync(() => root.render(<PageTakesBack.Provider value><TeamPage slug={slug} boardName={slug} onStartHuddle={() => {}} onOpenMemory={() => {}} /></PageTakesBack.Provider>));
    await settle();
  };
  const find = () => host.querySelector<HTMLInputElement>("input[type=search]")!;
  const row = () => [...host.querySelectorAll<HTMLButtonElement>(".tp-cards button")].find(b => b.textContent?.includes("zeta-9"))!;
  const busy = () => host.querySelector<HTMLButtonElement>(".tp-fil button:nth-child(2)")!;
  const back = () => host.querySelector<HTMLButtonElement>(".tp-back")!;
  try {
    await render("sample");
    busy().click();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(find(), "zeta");
    find().dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(host.querySelectorAll("[role=listitem]")).toHaveLength(15);
    const list = host.querySelector<HTMLElement>(".tp-list")!;
    list.scrollTop = 389;
    if (scenario === "removed") {
      // Simulate a list scrolled past Find. Keep focus on the adjacent visible row.
      find().getBoundingClientRect = () => new DOMRect(0, -300, 320, 44);
    }
    row().click();
    await settle();
    const button = (name: string) => [...document.querySelectorAll("button")].find(b => b.textContent === name)!;
    const refresh = async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); };
    if (scenario === "wideClean") {
      teammates = teammates.filter(m => m.name !== "zeta-9");
      await refresh();
      expect(back()).toBeNull();
      expect(host.querySelector<HTMLElement>(".tp-list")!.hidden).toBe(false);
      return;
    }
    if (scenario !== "clean") {
      button("Edit").focus();
      button("Edit").click();
      await settle();
      const input = (k: string) => document.querySelector<HTMLInputElement>("#tp-edit-zeta-9-" + k)!;
      const change = (k: string, value: string) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(k), value);
        input(k).dispatchEvent(new Event("input", { bubbles: true }));
      };
      change("d", "Draft Nine");
      if (["rename", "late", "partial", "faceRetry", "savedFace"].includes(scenario)) change("n", "River");
      await settle();
      if (scenario === "older") {
        expect(button("Save").disabled).toBe(true);
        expect(writes).toEqual([]);
        return;
      }
      if (["partial", "faceRetry", "savedFace"].includes(scenario)) {
        if (scenario !== "partial") document.querySelector<HTMLButtonElement>('.tp-edit [aria-checked="false"]')!.click();
        await settle();
        button("Save").click();
        await settle();
        await refresh();
        delay.resolve();
        await settle();
        expect(writes.length).toBe(scenario === "savedFace" ? 3 : 2);
        expect(document.querySelector(".tp-edit")?.textContent).toContain("failed");
        button("Save").click();
        await settle();
        expect(writes.filter(w => w.includes("/rename"))).toHaveLength(1);
        expect(writes.filter(w => w.includes("/avatars/river/teammate"))).toHaveLength(scenario === "faceRetry" ? 2 : scenario === "savedFace" ? 1 : 0);
        expect(targets).toEqual(writes.map((_, index) => index ? "second" : "first"));
        expect(writes.at(-1)).toContain("/river Draft Nine edit-board");
        expect(!!document.querySelector(".tp-edit")).toBe(false);
        return;
      }
      if (scenario === "face") {
        button("More looks and colours").focus();
        button("More looks and colours").click();
        await settle();
        expect(!!document.querySelector(".ave-modal")).toBe(true);
        teammates = teammates.filter(m => m.name !== "zeta-9");
        await refresh();
        expect(document.querySelector<HTMLButtonElement>(".ave-reset")?.disabled).toBe(true);
        expect(document.querySelector<HTMLButtonElement>(".ave-opt")?.disabled).toBe(true);
        document.querySelector<HTMLButtonElement>(".ave-modal .icon-btn")!.click();
        await settle();
        expect(!!document.activeElement?.closest(".tp-edit")).toBe(true);
        expect(writes).toEqual([]);
        return;
      }
      if (scenario === "replacement" || scenario === "override") {
        teammates = teammates.map(m => m.name === "zeta-9" ? { ...m, editTarget: "other", shared: scenario === "override", version: scenario === "override" ? "v1" : "v2" } : m);
        await refresh();
        expect(button("Save").disabled).toBe(true);
        expect(writes).toEqual([]);
        return;
      }
      if (scenario === "narrow") {
        input("d").focus();
        const layers = history.state.ckLayers;
        expect(layers.length).toBe(2);
        history.replaceState({ ckLayers: layers.slice(0, -1) }, "");
        window.dispatchEvent(new Event("popstate"));
        await settle();
        expect(!!document.querySelector(".confirm")).toBe(true);
        expect(list.hidden).toBe(true);
        document.querySelector<HTMLButtonElement>(".confirm .ghost")!.click();
        await settle();
        expect(document.activeElement === input("d")).toBe(true);
        expect(input("d").value).toBe("Draft Nine");
        expect(writes).toEqual([]);
        return;
      }
      if (scenario === "loading") {
        loading = true;
        await refresh();
        expect(input("d").value).toBe("Draft Nine");
        loading = false;
        await refresh();
        delay.resolve();
        await settle();
        expect(input("d").value).toBe("Draft Nine");
        expect(button("Save").disabled).toBe(false);
        expect(writes).toEqual([]);
        return;
      }
      failed = true;
      await refresh();
      expect(input("d").value).toBe("Draft Nine");
      failed = false;
      teammates = teammates.reverse().map(m => ({
        ...m, isDefault: m.name === "zeta-8", label: m.name === "zeta-9" ? "Updated label" : m.label,
      }));
      await refresh();
      if (scenario === "choice") {
        document.querySelector<HTMLDetailsElement>(".tp-details")!.open = true;
        document.querySelector<HTMLButtonElement>('[aria-label="Use on"]')!.click();
        await settle();
        document.querySelector<HTMLElement>('[role="option"]')!.click();
        await settle();
        button("Save").click();
        await settle();
        expect(writes).toEqual(["PUT /api/profiles/sample/huddle-presets/zeta-9 Draft Nine edit-global"]);
        return;
      }
      if (scenario === "save" || scenario === "rename") {
        button("Save").click();
        await settle();
        if (scenario === "save") await refresh();
        delay.resolve();
        await settle();
        expect(!!document.querySelector(".tp-edit")).toBe(false);
        const base = "/api/profiles/sample/huddle-presets/";
        expect(writes).toEqual(scenario === "save" ? ["PUT " + base + "zeta-9 Draft Nine edit-board"]
          : ["POST " + base + "zeta-9/rename river edit", "PUT " + base + "river Draft Nine edit-board"]);
        expect(back()).toBeTruthy();
        expect(button("Edit")).toBeTruthy();
        return;
      }
      if (scenario === "late") {
        button("Save").click();
        await settle();
        teammates = teammates.filter(m => m.name !== "zeta-9");
        await refresh();
        delay.resolve();
        await settle();
        expect(writes).toEqual(["POST /api/profiles/sample/huddle-presets/zeta-9/rename river edit"]);
        expect(button("Save").disabled).toBe(true);
        return;
      }
      if (scenario === "board") {
        await render("other");
        expect(input("d").value).toBe("Draft Nine");
        expect(button("Save").disabled).toBe(true);
        expect(writes).toEqual([]);
        return;
      }
      document.querySelector<HTMLButtonElement>('.tp-edit [role="radio"][aria-checked="false"]')!.click();
      await settle();
      const originalList = teammates;
      teammates = scenario === "scope" ? teammates.map(m => m.name === "zeta-9" ? { ...m, scope: "global" } : m)
        : teammates.filter(m => m.name !== "zeta-9");
      await refresh();
      button("Save")?.click();
      await settle();
      expect(writes).toEqual([]);
      expect(input("d")?.value).toBe("Draft Nine");
      expect(button("Save").disabled).toBe(true);
      expect(button("More looks and colours").disabled).toBe(true);
      expect(document.querySelector(".tp-edit")?.textContent).toContain("copy");
      if (scenario === "scope") {
        teammates = originalList;
        await refresh();
        expect(button("Save").disabled).toBe(true);
      }
      document.querySelector<HTMLButtonElement>(".tp-edit .tp-foot .ghost")!.click();
      await settle();
      document.querySelector<HTMLButtonElement>(".confirm .danger")!.click();
      await settle();
      if (scenario === "removed") {
        expect(document.activeElement?.textContent?.includes("zeta-7")).toBe(true);
        expect(list.scrollTop).toBe(389);
      } else expect(document.activeElement === find()).toBe(true);
      host.querySelector<HTMLButtonElement>(".tp-cards button")!.click();
      await settle();
      expect(document.querySelector(".tp-edit")).toBeNull();
      return;
    }
    expect(back()).toBeTruthy();
    back().click();
    await settle();
    expect(find().value).toBe("zeta");
    expect(busy().getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector(".tp-list")!.scrollTop).toBe(389);
    expect(document.activeElement === row()).toBe(true);
    row().click();
    await settle();
    expect(list.hidden).toBe(true);
    teammates = teammates.filter(m => m.name !== "zeta-9");
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(back() === null).toBe(true);
    expect(row()).toBeUndefined();
    expect(document.activeElement === find()).toBe(true);
    host.querySelector<HTMLButtonElement>(".tp-cards button")!.click();
    await settle();
    await render("other");
    expect(back() === null).toBe(true);
    expect(find().value).toBe("");
    expect(busy().getAttribute("aria-pressed")).toBe("false");
  } finally {
    root.unmount();
    host.remove();
    globalThis.ResizeObserver = observer;
    globalThis.fetch = original;
    globalThis.EventSource = source;
  }
});


test("a link straight to a teammate adds no Back step of its own; one opened from its card does", async () => {
  const { keptLayers } = await import("../../app/backEntry");
  const original = globalThis.fetch, source = globalThis.EventSource;
  globalThis.EventSource = class extends EventTarget { close() {} } as unknown as typeof EventSource;
  window.happyDOM.setInnerWidth(390);
  const mates = ["amber", "birch"].map(name => ({ name, label: name, does: "Checks", prompt: "Check it", isDefault: false, canWork: true, runsOn: { ai: "codex", aiName: "Codex" } }));
  globalThis.fetch = (async (url: string) => Response.json(url.endsWith("teammates") ? { teammates: mates }
    : { places: Array.from({ length: 9 }, (_, i) => ({ title: "Order " + i, ticketId: String(i), kind: "desk", state: "working", step: 2, steps: 3 })), teammates: {}, templates: {} })) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const layers = () => keptLayers(history.state).length;
  const places: unknown[] = [];
  const onPlace = (p: unknown) => places.push(p);
  try {
    const before = layers();
    flushSync(() => root.render(<TeamPage slug="sample" boardName="Sample" request={{ action: "open", name: "birch", n: 1 }} onPlace={onPlace} onStartHuddle={() => {}} onOpenMemory={() => {}} />));
    await settled(25);
    expect(host.querySelector(".tp-title")?.textContent).toBe("birch");
    expect(layers()).toBe(before);
    expect(places.at(-1)).toEqual({ action: "open", name: "birch", cards: false });
    host.querySelector<HTMLButtonElement>(".tp-back")!.click();
    await settled(25);
    host.querySelector<HTMLButtonElement>(".tp-card")!.click();
    await settled(25);
    expect(layers()).toBe(before + 1);
    expect(places.at(-1)).toEqual({ action: "open", name: "amber", cards: true });
    const tabs = host.querySelectorAll<HTMLButtonElement>(".tp-switch button");
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    expect(tabs[0].textContent).toBe("Right now · 9");
    expect(host.querySelectorAll(".tp-dot.working")).toHaveLength(9);
    expect(host.querySelector(".tp-columns")?.textContent).toContain("step 2 of 3");
    tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await settled(20);
    expect(document.activeElement === tabs[1]).toBe(true);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(layers()).toBe(before + 1);
    expect(places.at(-1)).toEqual({ action: "open", name: "amber", cards: true, settings: true });
    const panel = host.querySelector('[role=tabpanel]:not([hidden])')!;
    expect(panel.textContent).toContain("Check it");
    expect([...panel.querySelectorAll("button .tp-ln-t")].map(b => b.textContent)).toEqual(["Runs on", "Make default", "Shared memory", "Delete @amber"]);
  } finally {
    root.unmount();
    host.remove();
    globalThis.fetch = original;
    globalThis.EventSource = source;
  }
});

test("a Claude teammate's Accounts row opens Defaults at the accounts, and Back returns to the teammate", async () => {
  const { keptLayers } = await import("../../app/backEntry");
  const original = globalThis.fetch, source = globalThis.EventSource;
  globalThis.EventSource = class extends EventTarget { close() {} } as unknown as typeof EventSource;
  const mates = [["amber", "claude", "Claude"], ["birch", "codex", "Codex"]].map(([name, ai, aiName]) => ({ name, label: name, does: "Checks", prompt: "Check it", isDefault: false, canWork: true, shared: true, runsOn: { ai, aiName } }));
  const board = { slug: "sample", name: "Sample", path: "/tmp/sample" };
  globalThis.fetch = (async (url: string) => Response.json(url.endsWith("teammates") ? { teammates: mates }
    : url.includes("teamDefaults") ? { shared: {}, board, small: null }
    : url.endsWith("/api/profiles") ? [board]
    : url.includes("claude-signin/accounts") ? { auto: true, credit: true, canAdd: true, accounts: [{ id: "default", name: "Main account", main: true, email: "a@example.com", signedIn: true, chosen: true, inUse: true, fullUntil: null, usage: null }] }
    : url.includes("providers") || url.includes("ai-tools") || url.includes("templates") || url.includes("presets") ? []
    : { places: [], teammates: {}, templates: {} })) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const places: unknown[] = [];
  const line = (name: string) => [...host.querySelectorAll<HTMLButtonElement>(".tp-ln")].find((b) => b.querySelector(".tp-ln-t")?.textContent === name);
  const head = () => [...host.querySelectorAll<HTMLButtonElement>(".bset-fold-head")].find((b) => b.textContent?.startsWith("Accounts"));
  const view = (n: number, name: string, cards?: boolean) => flushSync(() => root.render(<TeamPage slug="sample" boardName="Sample" request={{ action: "open", name, n, cards }} onPlace={(p) => places.push(p)} onStartHuddle={() => {}} onOpenMemory={() => {}} />));
  const layers = () => keptLayers(history.state).length;
  try {
    view(1, "birch");
    await settled(25);
    expect(line("Shared memory")).toBeDefined();
    expect(line("Claude accounts")).toBeUndefined();
    const before = layers();
    view(2, "amber", true);
    await settled(25);
    expect(layers()).toBe(before + 1);
    expect([...host.querySelectorAll(".tp-ln-t")].map((e) => e.textContent).join()).toMatch(/Shared memory,Claude accounts/);
    host.querySelector<HTMLButtonElement>(".tp-switch button:last-child")!.click();
    await settled(20);
    for (const how of ["button", "gesture"]) {
      line("Claude accounts")!.click();
      await settled(50);
      expect(head()?.getAttribute("aria-expanded")).toBe("true");
      expect(host.querySelector('[role="radio"]')?.textContent).toContain("Main account");
      expect(places.at(-1)).toMatchObject({ action: "show", view: "defaults", board: false, accounts: "amber" });
      expect(layers()).toBe(before + 2);
      if (how === "button") host.querySelector<HTMLButtonElement>(".tp-back")!.click();
      else history.back();
      await settled(50);
      expect(host.querySelector(".tp-title")?.textContent).toBe("amber");
      expect(host.querySelector(".tp-switch .on")?.textContent).toBe("Settings");
      expect(layers()).toBe(before + 1);
    }
  } finally {
    root.unmount();
    host.remove();
    globalThis.fetch = original;
    globalThis.EventSource = source;
  }
});
