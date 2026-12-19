import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 1280, height: 800 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
// The board's live events (subscribe): a quiet stream.
(globalThis as { EventSource?: unknown }).EventSource = class { onmessage = null; onerror = null; onopen = null; addEventListener() {} close() {} };

const saved: Record<string, unknown>[] = [];
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const u = String(url);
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

const eff = ["low", "medium", "high", "xhigh", "max"];
const ais = [
  { id: "claude", canRun: true, ready: true, why: null, atLimit: false, resetAt: null, efforts: eff,
    models: [{ id: "opus", label: "Opus", efforts: eff, default: true, defaultEffort: null }] },
  { id: "codex", canRun: true, ready: true, why: null, atLimit: false, resetAt: null, efforts: eff,
    models: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol", efforts: eff, default: true, defaultEffort: null }] },
] as const;
const initial = { name: "reviewer", prompt: "Reviews.", provider: "claude" as const, model: "opus", effort: "high",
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

async function open() {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => {
    root!.render(createElement(TeammateEditor, {
      slug: "b1", boardName: "Board", initial: { ...initial, ...legacy }, isNew: false, scope: "global", current: null,
      ais: ais as never, onSaved: () => {},
    }));
  });
  await settle();
  await click(document.querySelector<HTMLElement>(".ro-card"));
}

const legacy = { account: "b" };
test("an old B pick has no controls and is dropped on save", async () => {
  await open();
  expect(document.querySelector('[aria-label="Claude account"]')).toBeNull();
  expect(document.body.textContent).not.toContain("Any with usage left");
  expect(document.querySelector(".ro-card-v")!.textContent).toBe("Claude · Opus · high effort");
  await click([...document.querySelectorAll<HTMLElement>(".ro-airow")].find((b) => b.textContent?.startsWith("Codex"))!);
  await click(byText("button", "Save"));
  await settle();
  expect(saved.at(-1)).toMatchObject({ provider: "codex" });
  expect(saved.at(-1)).not.toHaveProperty("account");
});
