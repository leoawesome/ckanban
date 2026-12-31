import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 1280, height: 800 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
(globalThis as { EventSource?: unknown }).EventSource = class { onmessage = null; onerror = null; onopen = null; addEventListener() {} close() {} };

const HEX = { bear: "b".repeat(32), fox: "f".repeat(32), otter: "0".repeat(32), claude: "c".repeat(32) };
const people = (names: string[]) => names.map((n) => ({ name: HEX[n as keyof typeof HEX], handle: n, label: n, face: null, ai: "claude", canWork: true, restsTill: null, why: null, outsideJobs: null }));
const ids = (names: string[]) => names.map((n) => HEX[n as keyof typeof HEX]);
const view = (names: string[], more: object = {}) => ({
  name: HEX.otter, handle: "otter", version: "v1", label: "Otter", scope: "global", reset: false, canDelete: true, why: null, default: null,
  jobs: [], desks: [], leaves: { meetings: [], visits: [] }, squads: [], people: people(names), ...more,
});
const job = (names: string[], key = "small") => ({ key, kind: key, title: key === "small" ? "Small jobs" : "Alerts", board: null, boardName: null, suggested: ids(names)[0], takers: ids(names) });
const asDefault = (names: string[]) => ({ everywhere: true, boards: [{ board: "b", boardName: "B" }], suggested: ids(names)[0], takers: ids(names), versions: {}, effective: {} });
/** What the board says now, and its answers to Delete in turn (none left: it is deleted). */
let now: object = view(["claude"]);
let answers: [number, object][] = [];
const sent: Record<string, unknown>[] = [];
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const u = String(url);
  if (u.includes("/handover")) return json(now);
  if (u.endsWith("/delete")) {
    sent.push(JSON.parse(String(init!.body)));
    const a = answers.shift();
    return a ? json(a[1], a[0]) : json({ deleted: { id: "d1", name: HEX.otter, handle: "otter", label: "Otter" } });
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

const MATE = { name: HEX.otter, handle: "otter", scope: "global", shared: true, canWork: true, runsOn: { ai: "claude" } } as import("../../lib/api").Teammate;
const done: unknown[] = [];
const open = async (h: object, mate = MATE) => {
  now = h;
  answers = [];
  sent.length = done.length = 0;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(createElement(DeleteSheet, { slug: "b", mate, mates: [mate], onDone: (d) => done.push(d), onClose: () => {} })));
  await settle();
};
const press = async (el: HTMLElement | null | undefined) => { await act(async () => el!.click()); await settle(); };
const go = () => press(document.querySelector<HTMLElement>(".btn.danger"));
const words = () => document.body.textContent!;
/** Every word and label on screen. */
const everything = () => [words(), ...[...document.querySelectorAll("*")].flatMap((e) => ["aria-label", "title"].map((a) => e.getAttribute(a)))].join("\n");

test("Delete: nothing to hand over is one step, and the shared teammate is named by its handle", async () => {
  await open(view(["claude"]));
  expect(words()).toContain("Delete @otter?");
  expect(words()).toContain("It has no jobs or desks of its own. It leaves the team on every board. Old chats keep its name, marked Deleted.");
  expect(everything()).not.toMatch(/[0-9a-f]{32}/);
  await go();
  expect(sent).toEqual([{ scope: "checked-global", expectedVersion: "v1", expectedDefault: null, takers: {} }]);
  expect(done).toEqual([{ id: "d1", handle: "otter", everywhere: true }]);
});

test("Delete: the default first asks who starts from now on, then its jobs go there unless somebody else is picked", async () => {
  await open(view(["bear", "fox"], { default: asDefault(["bear", "fox"]), jobs: [job(["bear", "fox"])] }));
  expect(words()).toContain("Pick a new default first");
  expect(everything()).not.toMatch(/[0-9a-f]{32}/);
  await press([...document.querySelectorAll<HTMLElement>(".tp-opts button")].at(-1));
  expect(words()).toContain("@fox is the new default. Everything goes to @fox unless you pick someone else.");
  expect(everything()).not.toMatch(/[0-9a-f]{32}/);
  await go();
  expect(sent[0]).toMatchObject({ default: HEX.fox, takers: { small: HEX.fox } });
});

test("Delete: when the team really changed it says so in one line, keeps what still holds, and can be finished", async () => {
  await open(view(["bear", "fox"], { jobs: [job(["bear", "fox"])] }));
  answers = [[409, { error: "Pick who takes over.", missing: ["alerts"], handover: view(["bear", "fox"], { version: "v2", jobs: [job(["bear", "fox"]), job(["fox"], "alerts")] }) }]];
  await go();
  expect(document.querySelector(".tp-changed")?.textContent).toBe("The team changed while this was open. Check who takes over, then delete.");
  expect(document.querySelector(".tp-changed")?.getAttribute("role")).toBe("status");
  expect(words()).toContain("Alerts");
  expect(words()).not.toContain("Reopen");
  expect(done).toEqual([]);
  await go();
  expect(sent[1]).toMatchObject({ expectedVersion: "v2", takers: { small: HEX.bear, alerts: HEX.fox } });
  expect(done).toHaveLength(1);
});

test("Delete: a new default who is gone meanwhile is picked again in the same window", async () => {
  await open(view(["bear", "fox"], { default: asDefault(["bear", "fox"]) }));
  await press([...document.querySelectorAll<HTMLElement>(".tp-opts button")].at(-1));
  answers = [[409, { error: "x", missing: ["default"], handover: view(["bear"], { default: asDefault(["bear"]) }) }]];
  await go();
  expect(words()).toContain("The team changed while this was open. Pick the new default again.");
  await press(document.querySelector<HTMLElement>(".tp-opts button"));
  await go();
  expect(sent[1]).toMatchObject({ default: HEX.bear });
  expect(done).toHaveLength(1);
});

test("Delete: a change that touches no choice goes through without a word; other failures say their own reason", async () => {
  await open(view(["claude"]));
  answers = [[409, { error: "It changed.", handover: view(["claude"], { version: "v2" }) }]];
  await go();
  expect(sent.map((b) => b.expectedVersion)).toEqual(["v1", "v2"]);
  expect(done).toHaveLength(1);
  act(() => root!.unmount());
  document.body.innerHTML = "";
  await open(view(["claude"]));
  answers = [[500, { error: "The disk is full." }], [409, { error: "Another change is being saved." }]];
  await go();
  expect(words()).toContain("The disk is full.");
  expect(document.querySelector(".tp-changed")).toBeNull();
  await go();
  expect(words()).toContain("Another change is being saved.");
  expect(done).toEqual([]);
});

test("Delete: the only teammate stays, and the window says why", async () => {
  await open(view([], { canDelete: false, why: "It is your only teammate." }));
  expect(words()).toContain("@otter can't be deleted");
  expect(words()).toContain("It is your only teammate.");
  expect(document.querySelector(".btn.danger")).toBeNull();
});

test("Delete: a board's version over a shared one says that both go", async () => {
  await open(view(["bear"], { sharedVersion: "base", scope: "board" }), { ...MATE, scope: "board" });
  expect(words()).toContain("both this board’s version and the shared version");
  await go();
  expect(sent[0]).toMatchObject({ scope: "checked-override", expectedSharedVersion: "base" });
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
