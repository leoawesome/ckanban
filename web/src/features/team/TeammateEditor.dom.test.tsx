// The teammate editor's Claude account (happy-dom, desktop width): with two accounts the Runs on picker shows
// "Any with usage left / Only A / Only B" under Claude with its hint, the Runs on row says "only B" and Save sends
// `account`; switching to Codex clears it; with one account there is no account row and no account words.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 1280, height: 800 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
// The board's live events (subscribe): a quiet stream.
(globalThis as { EventSource?: unknown }).EventSource = class { onmessage = null; onerror = null; onopen = null; addEventListener() {} close() {} };

let accounts = [{ id: "default", name: "A" }, { id: "b", name: "B" }];
const saved: Record<string, unknown>[] = [];
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const u = String(url);
  if (u.includes("/api/claude-signin/accounts")) {
    return json({ accounts: accounts.map((a) => ({ ...a, email: null, signedIn: true, usage: null })), active: "default", chrome: "default", home: "default", auto: true });
  }
  if (u.includes("/huddle-presets") && init?.method === "POST") {
    const body = JSON.parse(String(init.body));
    saved.push(body);
    return json({ ...body, model: body.model ?? null, mode: "tagged", lead: false, canEdit: false, workspace: "shared", source: "global" });
  }
  return json([]);
}) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TeammateEditor } = await import("./TeammateEditor");
const { reloadAccounts } = await import("../claudeAccounts/useClaudeAccounts");

const eff = ["low", "medium", "high", "xhigh", "max"];
const ais = [
  { id: "claude", canRun: true, ready: true, why: null, atLimit: false, resetAt: null, efforts: eff,
    models: [{ id: "opus", label: "Opus", efforts: eff, default: true, defaultEffort: null }] },
  { id: "codex", canRun: true, ready: true, why: null, atLimit: false, resetAt: null, efforts: eff,
    models: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol", efforts: eff, default: true, defaultEffort: null }] },
] as const;
const initial = { name: "reviewer", prompt: "Reviews.", provider: "claude" as const, model: "opus", effort: "high", account: null,
  mode: "tagged" as const, lead: false, canEdit: false, workspace: "shared" as const };

let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  saved.length = 0;
  document.body.innerHTML = "";
});

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5)); });
const byText = (sel: string, text: string) => [...document.querySelectorAll<HTMLElement>(sel)].find((e) => e.textContent?.trim() === text) ?? null;
const click = (el: HTMLElement | null) => act(() => { el!.click(); });

async function open(account: string | null = null) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root!.render(createElement(TeammateEditor, {
      slug: "b1", boardName: "Board", initial: { ...initial, account }, isNew: false, scope: "global", current: null,
      ais: ais as never, onSaved: () => {},
    }));
  });
  reloadAccounts();
  await settle();
  await click(document.querySelector<HTMLElement>(".ro-card"));
}

test("two accounts: pick Only B, the row and hint say so, Save sends account b", async () => {
  accounts = [{ id: "default", name: "A" }, { id: "b", name: "B" }];
  await open();
  const row = document.querySelector('[role="radiogroup"][aria-label="Claude account"]');
  expect([...row!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Any with usage left", "Only A", "Only B"]);
  expect(byText("button", "Any with usage left")!.getAttribute("aria-checked")).toBe("true");
  await click(byText("button", "Only B"));
  expect(document.querySelector(".ro-acct-hint")!.textContent)
    .toBe("If B runs out, @reviewer waits when B is back within 30 minutes, else moves to A with one note. On B it can't use Claude in Chrome.");
  expect(document.querySelector(".ro-card-v")!.textContent).toBe("Claude · only B · Opus · high effort");
  await click(byText("button", "Only A"));
  expect(document.querySelector(".ro-acct-hint")!.textContent).not.toContain("Claude in Chrome");
  await click(byText("button", "Only B"));
  await click(byText("button", "Save"));
  await settle();
  expect(saved.at(-1)).toMatchObject({ name: "reviewer", account: "b" });
});

test("switching the AI away from Claude clears the account", async () => {
  accounts = [{ id: "default", name: "A" }, { id: "b", name: "B" }];
  await open("b");
  expect(byText("button", "Only B")!.getAttribute("aria-checked")).toBe("true");
  await click([...document.querySelectorAll<HTMLElement>(".ro-airow")].find((b) => b.textContent?.startsWith("Codex"))!);
  expect(document.querySelector('[aria-label="Claude account"]')).toBeNull();
  expect(document.querySelector(".ro-card-v")!.textContent).not.toContain("only");
  await click(byText("button", "Save"));
  await settle();
  expect(saved.at(-1)).toMatchObject({ provider: "codex", account: null });
});

test("one account: no account row, no account words", async () => {
  accounts = [{ id: "default", name: "A" }];
  await open();
  expect(document.querySelector('[aria-label="Claude account"]')).toBeNull();
  expect(document.body.textContent).not.toContain("Any with usage left");
  expect(document.querySelector(".ro-card-v")!.textContent).toBe("Claude · Opus · high effort");
});
