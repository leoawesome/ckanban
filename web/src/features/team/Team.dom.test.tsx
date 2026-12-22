import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ width: 390, height: 844 });
afterAll(() => GlobalRegistrator.unregister());
const { TeamTab } = await import("./Team");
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
    : { lines: [], places: [], teammates: {}, templates: {}, saved: [], cleaned: [], watching: [] });
  }) as unknown as typeof fetch;
  const settle = () => settled(25);
  const render = async (slug: string) => {
    flushSync(() => root.render(<TeamTab slug={slug} boardName={slug} active openTicket={null} onStartHuddle={() => {}} />));
    await settle();
  };
  const find = () => host.querySelector<HTMLInputElement>("input[type=search]")!;
  const row = () => [...host.querySelectorAll<HTMLButtonElement>(".tp-rows button")].find(b => b.textContent?.includes("zeta-9"))!;
  const busy = () => host.querySelector<HTMLButtonElement>(".tp-fil button:nth-child(2)")!;
  const back = () => host.querySelector<HTMLButtonElement>("[aria-label='Back to the list']")!;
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
      row().focus();
      teammates = teammates.filter(m => m.name !== "zeta-9");
      await refresh();
      expect(document.activeElement?.getAttribute("aria-current")).toBe("true");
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
      button("Cancel").click();
      await settle();
      if (scenario === "wide") {
        expect(document.activeElement?.closest(".tp-rows")).toBeTruthy();
        expect(button("Edit")).toBeTruthy();
      } else {
        if (scenario === "removed") {
          expect(document.activeElement?.textContent?.includes("zeta-7")).toBe(true);
          expect(list.scrollTop).toBe(389);
        } else expect(document.activeElement === find()).toBe(true);
        host.querySelector<HTMLButtonElement>(".tp-rows button")!.click();
        await settle();
        expect(document.querySelector(".tp-edit")).toBeNull();
      }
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
    host.querySelector<HTMLButtonElement>(".tp-rows button")!.click();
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
