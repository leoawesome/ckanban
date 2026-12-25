import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 1280, height: 800 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
(globalThis as { EventSource?: unknown }).EventSource = class { onmessage = null; onerror = null; onopen = null; addEventListener() {} close() {} };

const handover = (takers: string[]) => ({
  name: "otter", label: "Otter", scope: "global", reset: false, canDelete: true, why: null,
  default: { everywhere: true, boards: [{ board: "b", boardName: "B" }], suggested: takers[0], takers, versions: Object.fromEntries(takers.map(t => [t, ["global", true, null]])), effective: {} },
  jobs: [{ key: "small", kind: "small", title: "Small jobs", board: null, boardName: null, suggested: takers[0], takers }],
  desks: [], leaves: { meetings: [], visits: [] }, squads: [],
  people: takers.map((name) => ({ name, label: name, face: null, ai: "claude", canWork: true, restsTill: null, why: null, outsideJobs: null })),
});
let there = ["bear", "fox"];
const sent: { default?: string; takers: Record<string, string> }[] = [];
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const u = String(url);
  if (u.includes("/legacy/handover")) return json({ ...handover([]), name:"legacy", default:null, jobs:[] });
  if (u.includes("/layer/delete")) {
    expect(JSON.parse(String(init?.body))).toEqual({ scope:"checked-override", expectedVersion:null, expectedSharedVersion:"base", expectedDefault:null, takers:{} });
    return json({ deleted:{ id:"both" } });
  }
  if (u.includes("/layer/handover")) return json({ ...handover([]), name:"layer", sharedVersion:"base", default:null, jobs:[] });
  if (u.includes("/stale/handover")) return json({ ...handover(["fox"]), name:"stale", sharedVersion:"base", default:{...handover(["fox"]).default, versions:{fox:["board",false,"new"]}, effective:{} } });
  if (u.endsWith("/handover?scope=checked-global")) return json(handover(there));
  if (u.endsWith("/otter/delete")) {
    const b = JSON.parse(String(init!.body));
    sent.push(b);
    if (!there.includes(b.default)) return json({ error: `@${b.default} can't be the new default: there is no such teammate on this board.`, missing: ["default"], handover: handover(there) }, 409);
    return json({ deleted: { id: "d1" } });
  }
  return json([]);
}) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { DeleteSheet, EditSheet } = await import("./TeamSheets");

let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  document.body.innerHTML = "";
});
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5)); });

test("a missing explicit replacement ends confirmation until Delete is reopened", async () => {
  const done: unknown[] = [];
  const mate = { name: "otter", scope: "global", isDefault: true } as import("../../lib/api").Teammate;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const open = async (key: string) => {
    await act(async () => { root!.render(createElement(DeleteSheet, { key, slug: "b", mate, mates: there.map(name => ({ ...mate, name, shared: true, runsOn: { ai: "claude" } } as typeof mate)), onDone: d => done.push(d), onClose: () => {} })); });
    await settle();
    await act(async () => { [...document.querySelectorAll<HTMLElement>(".tp-opts button")].at(-1)!.click(); });
    await settle();
  };
  const go = async () => { await act(async () => { document.querySelector<HTMLElement>(".btn.danger")!.click(); }); await settle(); };
  await open("first");
  expect(document.body.textContent).toContain("Everything goes to @fox");
  there = ["bear"];
  await go();
  expect(document.body.textContent).toContain("Reopen Delete");
  expect(document.activeElement?.textContent).toBe("Close");
  expect(document.querySelector(".btn.danger")).toBeNull();
  expect(document.body.textContent).not.toContain("Everything goes");
  expect(done).toEqual([]);
  await open("second");
  expect(document.body.textContent).toContain("Everything goes to @bear");
  await go();
  const request = (name: string, options: string[]) => ({
    scope: "checked-global", expectedVersion: null, expectedDefault: handover(options).default, takers: { small: name }, default: name,
  });
  expect(sent).toEqual([request("fox", ["bear", "fox"]), request("bear", ["bear"])]);
  expect(done).toEqual([{ id: "d1", name: "otter" }]);
});

for (const name of ["layer","stale","legacy"]) test("reviewed removal " + name, async () => {
  const done: unknown[] = [];
  const mate = { name, runsOn:{ai:"claude"}, canWork:true, scope: "board", shared: true, isDefault: name === "stale" } as import("../../lib/api").Teammate;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(createElement(DeleteSheet, { slug:"b", mate, mates:[{ ...mate, name:"fox", shared:false, version:"old" }], onDone:d=>done.push(d), onClose:()=>{} })));
  await settle();
  expect(document.body.textContent).toContain(name === "layer" ? "both this board’s version and the shared version" : "Reopen Delete");
  expect(document.querySelector(".tp-opts")).toBeNull();
  if (name === "layer") {
    await act(async () => document.querySelector<HTMLElement>(".btn.danger")!.click());
    await settle();
    expect(done).toEqual([{ id:"both", name }]);
  } else expect(document.querySelector(".btn.danger")).toBeNull();
});

test("the job picker shows handles and assigns by permanent ID", async () => {
  const { JobSheet } = await import("./TeamSheets");
  const name = "a".repeat(32);
  const mate = { name, handle: "claude", label: "Claude", canWork: true, runsOn: { ai: "claude" } } as import("../../lib/api").Teammate;
  let picked = "";
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(createElement(JobSheet, {
    job: { id: "alerts", kind: "alerts", title: "Alerts", scope: "global", off: null },
    mates: [mate], onPick: async id => { picked = id; }, onClose: () => {},
  })); });
  const row = document.querySelector<HTMLElement>('[role="radio"]')!;
  expect(row.textContent).toContain("@claude");
  await act(async () => row.click());
  expect(picked).toBe(name);
});

test("alert status shows the watcher label while keeping the Inbox count", async () => {
  const { HelperStatusLine } = await import("../chat/Messages");
  const name = "a".repeat(32);
  const status = { on: true, by: { name, label: "QA lead" }, line: `@${name} is watching, checked 0:05, 13 wait on you` } as import("../helper/helper").HelperStatus;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(createElement(HelperStatusLine, { status, total: 10 })); });
  expect(document.body.textContent).toContain("@QA lead is watching, checked 0:05 · 10 need you on all boards");
});

test("Edit: Cancel asks before typed words go, and closes at once when nothing changed", async () => {
  let closed = 0;
  const mate = { name: "otter", label: "Otter", does: "Checks", prompt: "Check it.", scope: "global", editTarget: {} } as unknown as import("../../lib/api").Teammate;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(createElement(EditSheet, { slug: "b", mate, taken: [], unavailable: null, onRename() {}, onSaved() {}, onClose: () => { closed++; } })); });
  await settle();
  const press = async (s: string) => { await act(async () => { document.querySelector<HTMLElement>(s)!.click(); }); await settle(); };
  await press(".tp-foot .ghost");
  expect([closed, !!document.querySelector(".confirm")]).toEqual([1, false]);
  const box = document.querySelector<HTMLTextAreaElement>("#tp-edit-otter-p")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, "Check it twice.");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press(".tp-foot .ghost");
  expect(document.querySelector(".confirm")?.textContent).toContain("Discard changes?");
  expect(closed).toBe(1);
  await press(".confirm .btn");
  expect(box.value).toBe("Check it twice.");
  await press(".tp-foot .ghost");
  await press(".confirm .danger");
  expect(closed).toBe(2);
});
