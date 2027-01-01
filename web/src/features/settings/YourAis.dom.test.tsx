// "Your AIs" in Team → Defaults: the list, the window that removes an AI, its Undo, and Add an AI.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { until as untilIn } from "../../lib/pageWait";

GlobalRegistrator.register({ width: 1280, height: 800 });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
const { createElement, Fragment } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TeamDefaults } = await import("./BoardSettingsDialog");
const { Toaster } = await import("../../components/toast");
const { setProviders } = await import("../../hooks/useProviders");

const until: typeof untilIn = (read) => untilIn(read, 3_000);
const ai = (id: string, name: string, more: object = {}) => ({ id, name, installed: true, signedIn: true, removed: false, account: null, plan: null, models: [], capabilities: {}, usage: null, ...more });
const mate = (name: string, on: string) => ({ name, handle: name, shared: true, runsOn: { ai: on, aiName: on } });
const board = { slug: "shop", name: "Shop", path: "/shop" };
const removal = (version: string, more: object = {}) => ({
  ai: "codex", name: "Codex", canRemove: true, why: null, version, next: { ai: "claude", name: "Claude" }, people: [], tickets: [], stays: [], claudeOnly: [],
  teammates: [{ id: "cody", handle: "cody", label: "Cody", hidden: false, preset: "delete", jobs: [], desks: [], default: null, working: 0 }, { id: "mira", handle: "mira", label: "Mira", hidden: false, preset: "move", jobs: [], desks: [], default: null, working: 0 }], ...more });

let list: ReturnType<typeof ai>[];
let team: ReturnType<typeof mate>[];
let sent: { path: string; body: any }[];
let onRemove: () => Response;
let root: ReturnType<typeof createRoot>;
const original = globalThis.fetch;
beforeEach(() => {
  setProviders(null);
  sent = [];
  list = [ai("claude", "Claude"), ai("codex", "Codex"), ai("gemini", "Gemini", { installed: false, signedIn: null }), ai("grok", "Grok", { installed: false, signedIn: null })];
  team = [mate("pip", "claude"), mate("cody", "codex"), mate("mira", "codex")];
  onRemove = () => {
    list = list.map((p) => p.id === "codex" ? { ...p, removed: true } : p);
    team = [mate("pip", "claude"), mate("mira", "claude")];
    return Response.json({ removed: { id: "r1", ai: "codex", name: "Codex", at: "", instead: "claude", deleted: ["cody"], moved: ["mira"], tickets: 0 } });
  };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") sent.push({ path, body: JSON.parse(String(init.body ?? "{}")) });
    if (path.endsWith("/ais/codex/removal")) return Response.json(removal("v1"));
    if (path.endsWith("/ais/codex/remove")) return onRemove();
    if (path.endsWith("/ais/undo-remove")) { list = list.map((p) => ({ ...p, removed: false })); return Response.json({ restored: { ai: "codex", name: "Codex", desksKept: [], stayDeleted: [] } }); }
    if (path.endsWith("/ais/codex/add")) { list = list.map((p) => ({ ...p, removed: false })); return Response.json({ added: { ai: "codex", name: "Codex", hasTeammate: false } }); }
    if (path.includes("/api/providers")) return Response.json(list);
    if (path.includes("teamDefaults=1")) return Response.json({ shared: {}, board, small: null });
    if (path.endsWith("/teammates")) return Response.json({ coreAgent: "pip", coreRevision: 1, boardOverride: null, default: "pip", teammates: team, legacyOwners: [], jobs: [] });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(Fragment, null, createElement(TeamDefaults, { slug: "shop", scope: "", onScope() {}, reload() {}, onDirty() {} }), createElement(Toaster)));
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });

const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
const row = (id: string) => document.querySelector<HTMLElement>(`.bset-yai[data-ai="${id}"]`);
const button = (text: string) => all("button").find((b) => (b.getAttribute("aria-label") ?? b.textContent) === text) as HTMLButtonElement | undefined;
const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]');
const openRow = async (id: string) => { (await until(() => row(id)?.textContent!.includes("teammate") && row(id)))!.querySelector<HTMLElement>(".bset-yai-head")!.click(); };
const openRemove = async () => {
  await openRow("codex");
  (await until(() => button("Remove Codex")))!.click();
  await until(() => sheet()?.textContent!.includes("@cody"));
};
/** The window's own button; the row behind it has the same name. */
const confirm = () => (sheet()!.querySelector(".tp-foot .danger") as HTMLButtonElement).click();

test("a closed row says who uses the AI, with no badge while all is well; removing and Undo send what the window shows", async () => {
  await until(() => row("codex")?.textContent!.includes("2 teammates"));
  expect(all(".bset-yai").map((r) => r.dataset.ai)).toEqual(["claude", "codex"]);
  expect(all(".bset-yai .badge").length).toBe(0);
  await openRemove();
  expect(sheet()!.textContent).toContain("All boards stop offering and using it.");
  expect(sheet()!.textContent).toContain("signed in");
  confirm();
  await until(() => !row("codex"));
  expect(sent.find((s) => s.path.endsWith("/remove"))!.body).toEqual({ version: "v1", teammates: { cody: "delete", mira: "move" }, takers: {} });
  (await until(() => document.querySelector<HTMLElement>(".toast-action")))!.click();
  await until(() => row("codex"));
  expect(sent.find((s) => s.path.endsWith("/undo-remove"))!.body).toEqual({ id: "r1" });
});

test("something changed meanwhile: the window says so, shows the fresh choices and keeps the picks", async () => {
  const done = onRemove;
  onRemove = () => { onRemove = done; return Response.json({ error: "Something changed.", removal: removal("v2") }, { status: 409 }); };
  await openRemove();
  (all('[aria-label="What happens to @cody"]')[0]).click();
  (await until(() => all('[role="option"]').find((o) => o.textContent === "Move to Claude")))!.click();
  await until(() => all('[aria-label="What happens to @cody"]')[0].textContent!.includes("Move"));
  confirm();
  await until(() => sheet()?.textContent!.includes("Something changed while this was open."));
  confirm();
  await until(() => !row("codex"));
  expect(sent.filter((s) => s.path.endsWith("/remove")).map((s) => [s.body.version, s.body.teammates.cody])).toEqual([["v1", "move"], ["v2", "move"]]);
});

test("the only AI that works can't be removed, and its row says why", async () => {
  list = list.map((p) => p.id === "codex" ? { ...p, signedIn: false } : p);
  await openRow("claude");
  await until(() => button("Remove Claude"));
  expect(button("Remove Claude")!.disabled).toBe(true);
  expect(row("claude")!.textContent).toContain("Claude is the only AI that works here. Add another one before you remove it.");
  // One that needs the user says so while closed, and can go.
  expect(row("codex")!.textContent).toContain("Not signed in");
});

test("a removed AI waits in Add an AI, and comes back without its teammates", async () => {
  onRemove();
  await until(() => button("Add an AI") && !row("codex"));
  button("Add an AI")!.click();
  (await until(() => button("Add Codex")))!.click();
  await until(() => row("codex"));
  expect(document.body.textContent).toContain("Codex is added. No teammate runs on it yet.");
  expect(row("codex")!.textContent).toContain("no teammate uses it");
});
