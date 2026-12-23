// Board settings: the short page. What it shows about teammates, when its folds open, what a save sends, a refused folder.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { settled, until as wait } from "../../lib/pageWait";

GlobalRegistrator.register({ width: 1280, height: 800 });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BoardSettingsDialog } = await import("./BoardSettingsDialog");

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
  expect(all(".bset-tw-row, .bset-ai-card").length).toBe(0);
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
