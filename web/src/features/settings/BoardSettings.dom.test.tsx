// Board settings: the short page. What it shows about teammates, when its folds open, what a save sends, a refused folder.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { settled, until as wait } from "../../lib/pageWait";

GlobalRegistrator.register({ width: 1280, height: 800 });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BoardSettingsDialog, TeamDefaults } = await import("./BoardSettingsDialog");

const mates = [{ name: "pip", handle: "pip", shared: true, runsOn: { ai: "claude", aiName: "Claude" } }, { name: "cody", handle: "cody", shared: true, runsOn: { ai: "codex", aiName: "Codex" } }];
let board: Record<string, unknown>;
let team: Record<string, unknown>;
let sent: Record<string, unknown>[];
let refuse: string | null;
let opened: number;
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  board = { slug: "shop", name: "Shop", path: "/shop", copyFiles: [".env"], setupCommand: "npm ci", setupDetected: { at: "", copyFiles: [".env"], setupCommand: "npm ci", setupFrom: ["package.json"] } };
  team = { coreAgent: "pip", coreRevision: 1, boardOverride: null, default: "pip", teammates: mates, legacyOwners: [], jobs: [{ kind: "small", who: "pip", off: null }] };
  sent = [];
  refuse = null;
  opened = 0;
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      const body = JSON.parse(String(init.body));
      sent.push(body);
      if (refuse) return Response.json({ error: refuse }, { status: 400 });
      board = { ...board, ...body, ...(body.path === "~/shop" ? { path: "/home/shop" } : {}) };
      return Response.json(board);
    }
    if (path.includes("teamDefaults=1")) return Response.json({ shared: { taskModels: { build: { teammate: "cody" } } }, board, small: null });
    if (path.endsWith("/teammates")) return Response.json(team);
    if (path.includes("detect-check")) return Response.json({ command: "", from: null });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });

const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
const fold = (title: string) => all(".bset-fold-head").find((b) => b.textContent!.includes(title))!;
const isOpen = (title: string) => fold(title).getAttribute("aria-expanded") === "true";
const start = async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(BoardSettingsDialog, { profile: board as never, onDirty: () => {}, onClose() {}, onSaved() {}, onDeleted() {}, onOpenTeam: () => { opened++; } }));
  await wait(() => all(".bset-mate-t small").some((x) => x.textContent!.startsWith("@")));
};
const type = async (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settled(10);
};
const field = (label: string) => document.getElementById(all("label").find((l) => l.textContent!.startsWith(label))!.getAttribute("for")!) as HTMLInputElement;
const save = async () => { document.querySelector<HTMLFormElement>(".bset-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); await settled(20); };
const who = () => document.querySelector(".bset-mate-t small")!.textContent;
const rowText = () => document.querySelector(".bset-mate")!.closest(".bset-row")!.textContent;

test("the groups in order, both folds closed, and no second editor of Team's choices", async () => {
  await start();
  expect(all(".bset-grp-head h4, .bset-fold .bset-row-label").map((h) => h.textContent)).toEqual(["Board", "This computer", "Publishing", "Where tickets work", "Team", "Getting each copy ready", "Checks and limits", "Delete"]
    .map((t) => t === "This computer" ? all(".bset-grp-head h4")[1].textContent : t));
  expect([isOpen("Getting each copy ready"), isOpen("Checks and limits")]).toEqual([false, false]);
  expect(all(".bset-tw-row, .bset-yai").length).toBe(0);
  expect(who()).toBe("@pip, same as all boards");
  expect(rowText()).not.toContain("for this board");
  all("button").find((b) => b.textContent === "Change in Team")!.click();
  expect(opened).toBe(1);
});

test("a board with its own default teammate and rows says so, and a save of another setting leaves them alone", async () => {
  Object.assign(board, { taskModels: { review: { model: "", effort: "", provider: "codex", teammate: "cody" } }, model: "opus", teammateJobs: { small: "cody" } });
  Object.assign(team, { boardOverride: "cody", default: "cody" });
  await start();
  expect(who()).toBe("@cody, set for this board");
  expect(rowText()).toContain("Also set for this board: Review, Small jobs, Models.");
  await save();
  expect(sent).toEqual([]);
  await type(field("Name"), "Shop 2");
  await save();
  expect(sent).toEqual([{ name: "Shop 2" }]);
});

test("a review row alone is named, with the shared default", async () => {
  Object.assign(board, { taskModels: { review: { teammate: "cody" }, fix: { model: "opus", effort: "high" } } });
  await start();
  expect(who()).toBe("@pip, same as all boards");
  expect(rowText()).toContain("Set for this board: Review.");
});

for (const [what, patch, copy, checks] of [
  ["own setup command", { setupCommand: "make" }, true, false], ["cleanup command", { cleanupCommand: "make clean" }, true, false], ["a found file taken out", { copyFiles: [] }, true, false],
  ["done check", { doneCheck: "npm test" }, false, true], ["stalled minutes", { stallMinutes: 0 }, false, true], ["big changes", { reviewLimit: 0 }, false, true],
  ["long chats", { freshChatTokens: 90000 }, false, true], ["Ultracode", { ultracode: true }, false, true], ["meetings", { huddleProvider: "codex" }, false, true],
] as const) test(`a fold opens by itself for: ${what}`, async () => {
  Object.assign(board, patch);
  await start();
  expect([isOpen("Getting each copy ready"), isOpen("Checks and limits")]).toEqual([copy, checks]);
});

test("the chat limit names its unit and the copy field tells how to add a file", async () => {
  await start();
  fold("Checks and limits").click();
  fold("Getting each copy ready").click();
  await settled(10);
  const limit = all(".bset-row-label").find((l) => l.textContent === "Start a long chat fresh above")!.closest(".bset-row")!;
  expect(limit.querySelector(".bset-unit-mark")!.textContent).toBe("thousand tokens");
  expect(limit.textContent).toContain("starts a new chat from the saved status");
  expect(field("Files to copy").placeholder).toBe("File name, then Enter");
});

test("a closed fold with something to fix opens and says so", async () => {
  await start();
  fold("Checks and limits").click();
  await settled(10);
  const minutes = all("input").find((i) => (i as HTMLInputElement).value === "20") as HTMLInputElement;
  await type(minutes, "x");
  expect(fold("Checks and limits").textContent).toContain("Fix the stalled-run minutes");
  expect(document.querySelector<HTMLButtonElement>(".bset-foot button[type=submit]")!.disabled).toBe(true);
  expect(isOpen("Checks and limits")).toBe(true);
});

test("a folder the server refuses: the reason is at the field, which has the keyboard, and goes with the next change", async () => {
  await start();
  refuse = "path is not a directory: /nowhere";
  await type(field("Folder"), "/nowhere");
  await save();
  const input = field("Folder");
  await wait(() => input.getAttribute("aria-invalid") === "true");
  expect(document.getElementById(input.getAttribute("aria-describedby")!.split(" ")[0])!.textContent).toBe("There is no folder at /nowhere. Choose one that exists.");
  expect(document.activeElement).toBe(input);
  expect(document.querySelector(".bset-foot-note")!.textContent).toBe("Nothing was saved. Fix the folder, then save again.");
  refuse = null;
  await type(input, "~/shop");
  expect(input.getAttribute("aria-invalid")).toBeNull();
  await save();
  // The page shows the folder as saved, and has nothing left to save.
  await wait(() => field("Folder").value === "/home/shop");
  expect(document.querySelector(".bset-foot-note")!.textContent).toStartWith("Saved.");
  await type(field("Name"), "Shop 2");
  await save();
  expect(sent.at(-1)).toEqual({ name: "Shop 2" });
});

const foot = () => document.querySelector(".bset-foot");

test("no Save bar until something changed; it goes when the change is taken back, and keeps the field in view", async () => {
  await start();
  expect(!!foot()).toBe(false);
  const name = field("Name");
  const views: unknown[] = [];
  name.scrollIntoView = (o?: unknown) => { views.push(o); };
  name.focus();
  await type(name, "Shop 2");
  expect(foot()!.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(false);
  expect(views).toEqual([{ block: "nearest" }]);
  await type(name, "Shop");
  expect(!!foot()).toBe(false);
});

test("the bar says Saved for a moment, then goes; an error keeps it", async () => {
  await start();
  await type(field("Name"), "Shop 2");
  await save();
  expect(document.querySelector(".bset-foot-note")!.textContent).toStartWith("Saved.");
  await wait(() => !foot(), 5000);
  refuse = "The disk is full";
  await type(field("Name"), "Shop 3");
  await save();
  expect(document.querySelector(".bset-foot-note")!.textContent).toContain("The disk is full");
}, 10_000);

test("as a window without the bar, ✕ and Esc close it; with a change they ask first", async () => {
  let closed = 0;
  const open = async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(createElement(BoardSettingsDialog, { profile: board as never, onClose() { closed++; }, onSaved() {}, onDeleted() {} }));
    await wait(() => !!document.querySelector(".bset-form"));
  };
  const cross = () => document.querySelector<HTMLButtonElement>('.modal [aria-label="Close"]')!.click();
  const esc = () => (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await open();
  expect(!!foot()).toBe(false);
  cross();
  await wait(() => closed === 1);
  esc();
  await wait(() => closed === 2);
  await type(field("Name"), "Shop 2");
  for (const leave of [cross, esc]) {
    leave();
    await wait(() => document.body.textContent!.includes("Discard changes?"));
    expect(closed).toBe(2);
    all("button").find((b) => /Keep|Cancel/.test(b.textContent!) && b.closest(".confirm, [role=alertdialog], .confirm-modal, .modal") && !b.closest(".bset-foot"))!.click();
    await wait(() => !document.body.textContent!.includes("Discard changes?"));
  }
});

test("Defaults: the heading that repeats Settings for is for screen readers, and one line about existing tickets", async () => {
  for (const scope of ["", "shop"]) {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(createElement(TeamDefaults, { slug: "shop", scope, onScope() {}, reload() {}, onDirty() {} }));
    await wait(() => all(".bset-row-label").some((l) => l.textContent === "Default teammate"));
    expect(!!document.querySelector("h3.bset-heading")).toBe(false);
    expect(document.querySelector("h3.sr-only")?.textContent).toBe(scope ? "Settings for Shop" : "Settings for all boards");
    expect(document.body.textContent!.match(/Existing tickets keep their teammates/g)).toHaveLength(1);
    expect(!!foot()).toBe(false);
    if (!scope) { root.unmount(); document.body.innerHTML = ""; }
  }
});

test("Small jobs saved under a teammate's older name shows that teammate, and picking the same one changes nothing", async () => {
  board.teammateJobs = { small: "momo-old" };
  team.legacyOwners = [{ name: "momo-old", label: "Momo", hidden: false, now: "cody" }];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(TeamDefaults, { slug: "shop", scope: "shop", onScope() {}, reload() {}, onDirty() {} }));
  const row = () => document.querySelector<HTMLElement>('[aria-label="Small jobs"]');
  await wait(() => !!row());
  expect(row()!.textContent).toContain("@cody");
  expect(document.body.textContent).not.toContain("(unavailable)");
  row()!.click();
  await wait(() => all('[role="option"]').length > 0);
  all('[role="option"]').find((o) => o.textContent!.includes("@cody"))!.click();
  await settled(20);
  expect(all("button").some((b) => b.textContent === "Save" && !(b as HTMLButtonElement).disabled)).toBe(false);
});

/** Opens the delete window of a board where `working` works, and answers its deletions with `answers`, in order. */
const deleteWindow = async (working: unknown[], answers: Response[]) => {
  const now = { working }, asked: string[] = [];
  const base = globalThis.fetch;
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.method === "DELETE") { asked.push(path); return answers.shift()!; }
    if (path.endsWith("/working")) return Response.json({ working: now.working });
    return base(path, init);
  }) as unknown as typeof fetch;
  let gone = 0;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(BoardSettingsDialog, { profile: board as never, onDirty: () => {}, onClose() {}, onSaved() {}, onDeleted() { gone++; } }));
  (await wait(() => all("button").find((b) => b.textContent!.startsWith("Delete board")))).click();
  const text = () => document.querySelector(".confirm-body")?.textContent ?? "";
  await wait(text);
  await type(document.querySelector<HTMLInputElement>(".confirm-type input")!, "Shop");
  const press = async () => { document.querySelector<HTMLButtonElement>(".confirm-actions .btn.danger")!.click(); await settled(20); };
  return { now, asked, text, press, gone: () => gone };
};
const oak = { kind: "run", id: "t_1", title: "Oak table" };

test("the delete window says what works on the board, and only then stops it", async () => {
  const w = await deleteWindow([oak], [new Response(null, { status: 204 })]);
  await wait(() => w.text().includes("1 ticket is working and will be stopped."));
  await w.press();
  expect(w.asked).toEqual(["/api/profiles/shop?force=1"]);
  expect(w.gone()).toBe(1);
});

test("a quiet board has no such line, and is deleted without stopping anything", async () => {
  const w = await deleteWindow([], [new Response(null, { status: 204 })]);
  expect(w.text()).not.toContain("will be stopped");
  await w.press();
  expect(w.asked).toEqual(["/api/profiles/shop"]);
  expect(w.gone()).toBe(1);
});

test("work that started meanwhile: the refusal and the line show, and the second press stops it", async () => {
  const w = await deleteWindow([], [Response.json({ error: "“Oak table” is working. Nothing was deleted." }, { status: 409 }), new Response(null, { status: 204 })]);
  w.now.working = [oak];
  await w.press();
  await wait(() => w.text().includes("1 ticket is working and will be stopped."));
  expect(document.querySelector(".confirm-body .form-error")!.textContent).toBe("“Oak table” is working. Nothing was deleted.");
  expect(w.gone()).toBe(0);
  await w.press();
  expect(w.asked).toEqual(["/api/profiles/shop", "/api/profiles/shop?force=1"]);
  expect(w.gone()).toBe(1);
});

test("the old refusal is gone while the board is being deleted", async () => {
  const w = await deleteWindow([oak], [Response.json({ error: "Couldn't stop “Oak table”." }, { status: 409 })]);
  await wait(() => w.text().includes("will be stopped"));
  await w.press();
  expect(w.text()).toContain("Couldn't stop");
  const base = globalThis.fetch;
  globalThis.fetch = ((path: string, init?: RequestInit) => (init?.method === "DELETE" ? new Promise(() => {}) : base(path, init))) as unknown as typeof fetch;
  await w.press();
  expect(w.text()).not.toContain("Couldn't stop");
  expect(document.querySelector(".confirm-actions .btn.danger")!.textContent).toBe("Deleting…");
});

test("phone Folder wraps, strips pasted line breaks and submits on Enter", async () => {
  const browser = (window as unknown as { happyDOM: { setInnerWidth(width: number): void } }).happyDOM;
  browser.setInnerWidth(390);
  try {
    await start();
    const folder = document.querySelector<HTMLTextAreaElement>(".bset-path textarea")!;
    expect(folder).toBeInstanceOf(HTMLTextAreaElement);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(folder, "/shop/\r\ncakes\n");
    folder.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" }));
    await settled(10);
    expect(folder.value).toBe("/shop/cakes");
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    folder.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    await wait(() => sent.length > 0);
    expect(sent).toEqual([{ path: "/shop/cakes" }]);
  } finally {
    browser.setInnerWidth(1280);
  }
});
