// Whether an AI is on this computer isn't known until the server's list is there: "Checking…", never "Not installed".
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { until as untilIn } from "../../lib/pageWait";

GlobalRegistrator.register({ width: 1280, height: 800 });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BoardSettingsDialog, TeamDefaults } = await import("./BoardSettingsDialog");
const { SignInSheet } = await import("../ticket/SignInSheet");
const { setProviders } = await import("../../hooks/useProviders");

const claude = { id: "claude", name: "Claude", installed: true, signedIn: true, account: null, plan: null, models: [], capabilities: {}, usage: null };
const board = { slug: "shop", name: "Shop", path: "/shop", huddleProvider: "claude" };
const team = { coreAgent: "pip", coreRevision: 1, boardOverride: null, default: "pip", teammates: [{ name: "pip", handle: "pip", shared: true, runsOn: { ai: "claude", aiName: "Claude" } }], legacyOwners: [], jobs: [] };
const until: typeof untilIn = (read) => untilIn(read, 3_000);
let answer: "late" | "refused" | "list";
let root: ReturnType<typeof createRoot>;
const original = globalThis.fetch;
beforeEach(() => {
  setProviders(null);
  globalThis.fetch = (async (path: string) => {
    if (path.includes("/api/providers")) return answer === "late" ? new Promise(() => {}) : answer === "refused" ? Response.json({ error: "Busy" }, { status: 500 }) : Response.json([claude]);
    if (path.includes("teamDefaults=1")) return Response.json({ shared: {}, board, small: null });
    if (path.endsWith("/teammates")) return Response.json(team);
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });

const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
const badges = () => all(".ai-state").map((b) => b.textContent);
const page = () => document.body.textContent!;
const defaults = () => root.render(createElement(TeamDefaults, { slug: "shop", scope: "shop", onScope() {}, reload() {}, onDirty() {} }));
const rows = () => all(".dk-opt small").map((r) => r.textContent);
const button = (text: string) => all("button").find((b) => b.textContent === text)!;
/** Board settings, Checks and limits, the menu of the AI for meetings. */
async function meetings() {
  root.render(createElement(BoardSettingsDialog, { profile: board as never, onDirty() {}, onClose() {}, onSaved() {}, onDeleted() {}, onOpenTeam() {} }));
  (await until(() => all(".bset-fold-head").find((b) => b.textContent!.includes("Checks and limits")))).click();
  (await until(() => document.querySelector<HTMLElement>('[aria-label^="In meetings"]'))).click();
  return (await until(() => all('[role="option"]').find((o) => o.textContent!.includes("Codex")))).textContent!;
}

// The order counts: an ask that never ends keeps the page from asking again, so "late" comes last.
test("a refused list: Couldn't check, and Check again brings the answer", async () => {
  answer = "refused";
  defaults();
  await until(() => badges().length > 1 && badges().every((b) => b === "Couldn't check"));
  expect(page()).not.toContain("Not installed");
  expect(page()).not.toContain("Install Codex");
  answer = "list";
  button("Check again").click();
  await until(() => badges()[0] === "Signed in");
  expect(badges().slice(1).every((b) => b === "Not installed")).toBe(true);
  expect(page()).toContain("Install Codex");
});

test("the sign-in sheet after a refusal, then with the list", async () => {
  answer = "refused";
  root.render(createElement(SignInSheet, { onClose() {} }));
  await until(() => rows().includes("Couldn't check"));
  expect(rows().join()).not.toContain("Install");
  answer = "list";
  button("Check again").click();
  await until(() => rows().some((r) => r!.startsWith("Install Codex")));
});

test("the AI for meetings after a refusal, then with the list", async () => {
  answer = "refused";
  expect(await meetings()).toContain("Couldn't check");
  expect(page()).toContain("Couldn't check which AIs can work here.");
  answer = "list";
  (await until(() => button("Check again"))).click();
  await until(() => !button("Check again"));
  document.querySelector<HTMLElement>('[aria-label^="In meetings"]')!.click();
  await until(() => all('[role="option"]').some((o) => /Codex.*Not installed/.test(o.textContent!)));
});

test("a list that is late: Checking… in all three places", async () => {
  answer = "late";
  defaults();
  await until(() => badges().length > 1);
  expect(new Set(badges())).toEqual(new Set(["Checking…"]));
  expect(page()).not.toContain("Install ");
  root.render(createElement(SignInSheet, { onClose() {} }));
  await until(() => rows().length > 1);
  expect(rows().slice(1).every((r) => r === "Checking…")).toBe(true);
  expect(await meetings()).toContain("Checking…");
});
