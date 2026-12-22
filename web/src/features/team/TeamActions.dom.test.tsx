import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ width: 390, height: 844 });
afterAll(() => GlobalRegistrator.unregister());
const { undoLatest } = await import("../../components/toast");
const { TeamPage } = await import("./Team");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { settled, until } = await import("../../lib/pageWait");

for (const refreshFirst of [true, false]) test(refreshFirst ? "Undo survives a list change before the delete receipt" : "a changed teammate cannot inherit Delete, default lookup or Runs on", async () => {
  window.happyDOM.setInnerWidth(390);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const original = globalThis.fetch, source = globalThis.EventSource;
  globalThis.EventSource = class extends EventTarget { close() {} } as unknown as typeof EventSource;
  const rows = ["amber", "birch", "cedar"].map((name,i) => ({ name, label:name, does:"Checks changes", learned:0, jobs:[], isDefault:!i, scope:"board", shared:false, canWork:true,
    runsOn:{ ai:"claude", aiName:"Claude" }, counts:{ desks:0, visiting:0, meetings:0, tasks:0, needsYou:0 } }));
  let teammates = rows;
  const requests: string[] = [], writes: unknown[] = [];
  const undos: unknown[] = [];
  const pending: ((r: Response) => void)[] = [];
  globalThis.fetch = (async (url: string, init?:RequestInit) => {
    if (url.endsWith("/undo-delete")) {
      undos.push([url, JSON.parse(String(init?.body))]);
      return Response.json({ restored: { name: "amber" } });
    }
    if (url.includes("/handover") || init?.method === "PUT" || url.endsWith("/delete")) {
      requests.push(url);
      if (init?.body) writes.push(JSON.parse(String(init.body)));
      return new Promise<Response>(resolve => pending.push(resolve));
    }
    return Response.json(url.endsWith("/teammates") ? { teammates } : { lines:[], places:[], teammates:{}, templates:{}, saved:[], cleaned:[], watching:[], ais:["claude","codex"].map(id => ({ id, canRun:true, ready:true, efforts:["high"], models:[{ id, label:id, default:true, efforts:["high"] }] })) });
  }) as typeof fetch;
  const settle = () => settled(30);
  const render = async (slug = "sample") => {
    flushSync(() => root.render(<TeamPage slug={slug} boardName={slug} onStartHuddle={() => {}} onOpenMemory={() => {}} />));
    await settle();
  };
  const refresh = async (list: typeof rows) => { teammates = list; document.dispatchEvent(new Event("visibilitychange")); await settle(); };
  const click = async (selector:string, word="") => {
    const button = await until(() => [...document.querySelectorAll<HTMLButtonElement>(selector)].find(b => b.textContent?.includes(word)));
    button.click(); await settle();
  };
  const pick = (name:string) => click(".tp-cards button",name);
  const back = () => click(".tp-back");
  const close = () => click(".tp-foot .ghost");
  const h = (name:string) => Response.json({ name, scope:"board", reset:false, canDelete:true, default:name==="amber" ? { takers:["birch","cedar"], suggested:"birch", versions:{birch:["board",false,null], cedar:["board",false,null]}, effective:{}, boards:[{ board: "sample" }] } : null,
    jobs:[], desks:[], people:[], leaves:{meetings:[], visits:[]} });
  const resolve = async (r:Response) => { await until(() => pending.length); pending.shift()!(r); await settle(); };
  try {
    await render();
    await pick("birch");
    await click(".tp-tail .danger-text");
    await resolve(h("birch"));
    expect(document.querySelector(".tp-foot .danger")).toBeTruthy();
    if (refreshFirst) {
      await click(".tp-foot .danger");
      await refresh(rows.filter(m => m.name !== "birch"));
      await resolve(Response.json({ deleted:{ id:"birch-id" } }));
      expect(undoLatest()).toBe(true);
      await settle();
      expect(undoLatest()).toBe(false);
      expect(undos).toEqual([["/api/profiles/sample/teammates/undo-delete", { id: "birch-id" }]]);
      expect(writes).toHaveLength(1);
      return;
    }
    await refresh(rows.filter(m=>m.name!=="birch"));
    expect(document.body.textContent).toContain("Reopen");
    expect(document.querySelector(".tp-foot .danger")).toBeNull();
    await close(); if (host.querySelector(".tp-back")) await back(); await pick("cedar");
    expect(document.querySelector(".tp-sheet")).toBeNull();
    await refresh(rows); await back(); await pick("amber"); await click(".tp-tail .danger-text");
    await render("other"); await render(); await pick("amber"); await click(".tp-tail .danger-text");
    await resolve(h("amber"));
    expect(document.querySelector(".tp-opts")).toBeNull();
    await resolve(h("amber"));
    await click(".tp-opts button","cedar");
    expect(document.querySelector(".tp-foot .danger")).toBeNull();
    await resolve(h("amber"));
    await refresh(rows.map(m=>({...m,isDefault:m.name==="birch"})));
    expect(document.querySelector(".tp-foot .danger")).toBeNull();
    await close(); await refresh(rows);
    await click(".tp-tail .danger-text"); await resolve(h("amber")); await click(".tp-opts button","cedar"); await resolve(h("amber"));
    await click(".tp-foot .danger");
    await render("other"); await pick("birch"); await click(".tp-tail .danger-text");
    await resolve(Response.json({deleted:{id:"old"}}));
    expect(undoLatest()).toBe(true);
    await settle();
    expect(undoLatest()).toBe(false);
    expect(undos).toEqual([["/api/profiles/sample/teammates/undo-delete", { id: "old" }]]);
    await resolve(h("birch"));
    expect(document.querySelector(".tp-foot .danger")?.textContent).toContain("birch");
    await refresh(rows.map(m=>({...m,scope:"global",shared:true})));
    expect(document.querySelector(".tp-foot .danger")).toBeNull();
    await close();
    await click(".tp-side button","Claude");
    await click(".ro-model","Codex");
    await refresh(rows);
    expect(document.querySelector<HTMLButtonElement>(".ro-foot .primary")?.disabled).toBe(true);
    expect(document.querySelector(".ro-model.on")?.textContent).toContain("Codex");
    expect(requests).toEqual(["birch","amber","amber","amber","amber","amber"].map(n=>"/api/profiles/sample/teammates/"+n+"/handover?scope=checked-board")
      .concat("/api/profiles/sample/teammates/amber/delete","/api/profiles/other/teammates/birch/handover?scope=checked-board"));
    expect(writes).toEqual([expect.objectContaining({scope:"checked-board", default:"cedar", takers:{}})]);
    await render("other");
    expect(document.querySelector(".ro-model.on")?.textContent).toContain("Codex");
    expect(document.querySelector<HTMLButtonElement>(".ro-foot .primary")?.disabled).toBe(true);
    const openRuns = async () => { await pick("birch"); await click(".tp-side button","Claude"); await click(".ro-model","Codex"); };
    const save = () => click(".ro-foot .primary");
    root.render(null); await settle(); await render(); await openRuns(); await save();
    await render("other"); await render(); await openRuns();
    await resolve(Response.json({ error:"late" }, { status:409 }));
    expect(document.querySelector<HTMLButtonElement>(".ro-foot .primary")?.disabled).toBe(false);
    await save();
    await render("other"); await render(); await openRuns();
    await resolve(Response.json({}));
    expect(document.querySelector(".ro-model.on")?.textContent).toContain("Codex");
    await save();
    await resolve(Response.json({ error:"retry" }, { status:500 }));
    await save(); await resolve(Response.json({}));
    expect(document.querySelector(".ro-sheet")).toBeNull();
    expect(requests.slice(8)).toEqual(Array(4).fill("/api/profiles/sample/huddle-presets/birch"));
    expect(writes.slice(1)).toEqual(Array(4).fill(expect.objectContaining({scope:"checked-board", provider:"codex", expectedVersion:null})));
    await click(".tp-tail .danger-text"); await close(); await back(); await pick("cedar"); await click(".tp-tail .danger-text");
    await resolve(Response.json({error:"late"}, {status:409}));
    expect(document.querySelector(".tp-foot .danger")).toBeNull();
    await resolve(h("cedar"));
    expect(document.querySelector(".tp-foot .danger")?.textContent).toContain("cedar");
    expect(writes).toHaveLength(5);
    await close();
    window.happyDOM.setInnerWidth(1280);
    await settle();
    await pick("birch");
    await click(".tp-tail .danger-text");
    await refresh(rows.filter(m => m.name !== "birch"));
    await resolve(h("birch"));
    expect(document.querySelector(".tp-foot .danger")).toBeNull();
    expect(document.querySelector(".tp-sheet")?.textContent).toContain("Reopen");
    await close();
    await refresh(rows);
    await pick("amber");
    await click(".tp-tail .danger-text");
    await resolve(h("amber"));
    await refresh(rows.map(m => ({ ...m, isDefault: m.name === "cedar" })));
    expect(document.querySelector(".tp-opts")).toBeNull();
    await close();
    await pick("birch");
    await click(".tp-side button","Change");
    await click(".ro-model","Codex");
    await refresh(rows.filter(m => m.name !== "birch"));
    expect(document.querySelector(".ro-sheet h3")?.textContent).toContain("@birch");
    expect(document.querySelector(".ro-model.on")?.textContent).toContain("Codex");
    expect(document.querySelector<HTMLButtonElement>(".ro-foot .primary")?.disabled).toBe(true);
    expect(requests.slice(12)).toEqual(["birch","cedar","birch","amber"].map(n => "/api/profiles/sample/teammates/"+n+"/handover?scope=checked-board"));
    expect(writes).toHaveLength(5);
  } finally { root.unmount(); host.remove(); globalThis.fetch=original; globalThis.EventSource=source; }
});
