import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { Profile, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} } });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { act, createElement: h, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { setProviders } = await import("../../hooks/useProviders");
const { useTicketSettings, SettingsTrigger, RunSheet } = await import("./RunSettings");
const { StatusPill } = await import("../../components/StatusPill");
const { useDeskRun } = await import("./useDeskRun");
const { TicketMenu } = await import("./TicketMenu");
const { carryOn } = await import("./CarrySheet");

const profile = { slug: "sample", provider: "claude", model: "opus", mainModel: "haiku", effort: "high" } as Profile;
const initial = { id: "example", updatedAt: "opened", status: "planning", conversationProvider: "claude", running: false } as Ticket;
const expected = { updatedAt: "opened", who: "claude", ai: "claude", model: null, effort: null, ultracode: null, sessionRevision: null };
const calls: unknown[] = [];
const prefix = "/api/profiles/sample/tickets/example/desk/";
let response = initial;
let conflict = false;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (init?.method === "POST") {
    calls.push([url, JSON.parse(String(init.body))]);
    if (conflict) return Response.json({ error: "Close settings and reopen them." }, { status: 409 });
    return Response.json(response);
  }
  if (url === "/api/plan") return Response.json({ plans: { claude: {} } });
  if (url.endsWith("/teammates")) return Response.json({ teammates: [
    { name: "claude", aiOf: "claude", runsOn: { ai: "claude", model: "sonnet", effort: "high" }, canWork: true },
    { name: "ink", aiOf: null, runsOn: { ai: "claude", model: "opus", effort: "low" }, canWork: true },
    { name: "sam", runsOn: { ai: "codex", model: "gpt-6.3-astra", effort: "medium" }, canWork: true },
  ] });
  if (url.endsWith("/options")) return Response.json({ running: false, options: [{ who: "sam", canWork: true, loses: ["chrome"] }] });
  return Response.json({});
}) as unknown as typeof fetch;
setProviders([{ id: "codex", installed: true, models: [
  { id: "gpt-6.3-astra", efforts: ["medium", "high"] },
  { id: "other", efforts: ["low"], defaultEffort: "low" },
] }] as any);
function Editor({ ticket, stopping }: { ticket: Ticket; stopping: boolean }) {
  const [open, setOpen] = useState(false);
  const settings = useTicketSettings(profile, ticket);
  const { locked, changeRun, pause, resume } = useDeskRun(profile.slug, ticket, stopping, message => { throw Error(message); });
  const onOpen = () => setOpen(true);
  return <>
    {h(StatusPill, { ticket, paused: resume, onPick: () => {} })}
    {h(SettingsTrigger, { settings, disabled: locked, onOpen })}
    {h(TicketMenu, { ticket, working: !!ticket.running, runSettings: { disabled: locked, onOpen, value: settings.effective.text } } as any)}
    {(resume || pause) && <button onClick={changeRun}>{resume ? "Resume" : "Pause"}</button>}
    {open && !locked && h(RunSheet, { ticket, settings, profile, onClose: () => setOpen(false) })}
  </>;
}
let root: ReturnType<typeof createRoot>;
async function render(ticket = initial, stopping = false) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(h(Editor, { ticket, stopping })));
}
const el = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
async function click(name: string) {
  const button = name.startsWith(".") ? el(name) :
    [...document.querySelectorAll<HTMLElement>(el("[role=listbox]") ? "[role=option]" : "button")].find(b => b.textContent?.trim() === name)!;
  expect(button).toBeTruthy();
  await act(async () => button.click());
}
afterEach(() => {
  act(() => root.unmount());
  root = undefined!;
  document.body.innerHTML = "";
  calls.length = 0;
  conflict = false;
});

test("main Claude model follows the built-in teammate across the header, menu and picker", async () => {
  await render(initial);
  expect(el(".header-desk").textContent).toContain("Sonnet · high");
  await render({ ...initial, main: true, teammate: "ink" });
  expect(el(".header-desk").textContent).toContain("Opus · low");
  await render({ ...initial, main: true });
  expect(el(".header-desk").textContent).toContain("Haiku · high");
  await click(".more-btn");
  expect(el(".run-settings-item").textContent).toContain("Haiku · high");
  await click(".run-settings-item");
  expect(el(".run-sheet .select-trigger").textContent).toContain("Haiku");
  await click("@ink");
  expect(el(".run-sheet .select-trigger").textContent).toContain("Opus");
  await click("@sam");
  expect(el(".run-sheet .select-trigger").textContent).toContain("GPT-6.3 Astra");
  await click(".run-row + .run-row .select-trigger");
  expect(el("[role=listbox]").textContent).not.toContain("low");
  await click("high");
  await click("@claude");
  expect(el(".run-sheet .select-trigger").textContent).toContain("Haiku");
});

test("reset previews the main model and saves inheritance after a ticket override", async () => {
  await render({ ...initial, main: true, model: "opus", effort: "low" });
  expect(el(".header-desk").textContent).toContain("Opus · low");
  await click(".header-desk");
  await click("Use teammate defaults");
  expect(el(".run-sheet .select-trigger").textContent).toContain("Haiku");
  expect(el(".run-row + .run-row .select-trigger").textContent).toContain("high");
  await click("Save for this ticket");
  expect(calls).toEqual([[prefix + "settings", { who: "claude", model: null, effort: null, expected: { ...expected, model: "opus", effort: "low" } }]]);
});

test("cancel discards drafts, menu saves one named override and reopen shows full values", async () => {
  await render();
  await click(".header-desk");
  await click("@sam");
  expect(el(".run-sheet").textContent).toContain("GPT-6.3 Astra");
  expect(el(".run-sheet").textContent).toContain("earlier chat");
  expect(el(".run-sheet").textContent).toContain("Chrome");
  await click("Cancel");
  expect(calls).toEqual([]);
  await click(".more-btn");
  await click(".run-settings-item");
  expect(el("[aria-pressed=true]").textContent).toContain("claude");
  await click("@sam");
  await click(".run-sheet .select-trigger");
  await click("Other");
  expect(el(".run-sheet").textContent).toContain("low");
  await click("Use teammate defaults");
  await click(".run-sheet .select-trigger");
  await click("GPT-6.3 Astra");
  await click(".run-row + .run-row .select-trigger");
  await click("high");
  response = { ...initial, conversationProvider: null, teammate: "sam", provider: "codex", model: "gpt-6.3-astra", effort: "high" };
  await click("Save for this ticket");
  expect(calls).toEqual([[prefix + "settings", { who: "sam", model: "gpt-6.3-astra", effort: "high", expected }]]);
  await render(response);
  expect(el(".header-desk").textContent).toContain("GPT-6.3 Astra · high");
  await click(".header-desk");
  await click("Use teammate defaults");
  await click("Save for this ticket");
  expect(calls.at(-1)).toEqual([prefix + "settings", { who: "sam", model: null, effort: null, expected: { ...expected, who: "sam", ai: "codex", model: "gpt-6.3-astra", effort: "high" } }]);
});

test("pause keeps all switches locked until idle, resume is separate for either pause marker", async () => {
  const working = { ...initial, running: true };
  response = { ...working, ticketPaused: true };
  await render(working);
  expect(el(".header-desk").disabled).toBe(true);
  await click(".more-btn");
  expect(el(".run-settings-item").disabled).toBe(true);
  await click(".more-btn");
  await expect(carryOn(profile.slug, working, "sam")).rejects.toThrow("Pause");
  await click("Pause");
  await render(response, true);
  expect(el(".header-desk").disabled).toBe(true);
  expect(document.body.textContent).not.toContain("Resume");
  await render({ ...response, running: false });
  expect(el(".header-desk").disabled).toBe(false);
  expect(document.body.textContent).toContain("Resume");
  await render({ ...initial, status: "review", outcome: "done" });
  expect(el(".status-pill").textContent).toBe("Review");
  expect(document.body.textContent).not.toContain("Resume");
  await render({ ...initial, status: "review", outcome: "stopped" });
  expect(el(".status-pill").textContent).toBe("Paused");
  expect(calls).toEqual([[prefix + "pause", {}]]);
  await click("Resume");
  expect(calls).toEqual([[prefix + "pause", {}], [prefix + "resume", {}]]);
});

test("a ticket waiting on a meeting has no run to pause and keeps settings locked", async () => {
  await render({ ...initial, status: "in_progress", autoHuddle: { state: "live" } });
  expect(el(".header-desk").disabled).toBe(true);
  expect([...document.querySelectorAll("button")].some(b => b.textContent === "Pause")).toBe(false);
});

test("an idle In Progress ticket only offers Pause for a queued folder reply", async () => {
  const idle: Ticket = { ...initial, status: "in_progress", running: false };
  const hasPause = () => [...document.querySelectorAll("button")].some(b => b.textContent === "Pause");
  await render(idle);
  expect(hasPause()).toBe(false);
  await render({ ...idle, slotWait: { at: "now", from: { status: "review", outcome: "done" } },
    queued: [{ id: "msg", at: "now", text: "continue", state: "queued" }] });
  expect(hasPause()).toBe(true);
});

test("live updates keep the opening revision and raw legacy level out of the new draft", async () => {
  await render({ ...initial, sessionId: "private", sessionStarted: true, effort: "ultracode" });
  await click(".header-desk");
  await render({ ...initial, updatedAt: "later", teammate: "ink", effort: "medium" });
  conflict = true;
  await click("Save for this ticket");
  expect(el(".run-sheet [role=alert]").textContent).toContain("reopen");
  expect(calls).toEqual([[prefix + "settings", { who: "claude", model: null, effort: "xhigh",
    expected: { ...expected, sessionRevision: new Bun.CryptoHasher("sha256").update("private").digest("hex"), effort: "ultracode" } }]]);
});

test("a restricted model previews the inherited fallback, saves, reloads and resets", async () => {
  const sam = { ...initial, teammate: "sam", conversationProvider: "codex" } as Ticket;
  await render(sam);
  await click(".header-desk");
  await click(".run-sheet .select-trigger");
  await click("Other");
  expect(el(".run-row + .run-row .select-trigger").textContent).toContain("low");
  await click("Save for this ticket");
  expect(calls).toEqual([[prefix + "settings", { who: "sam", model: "other", effort: null,
    expected: { ...expected, who: "sam", ai: "codex" } }]]);
  await render({ ...sam, model: "other", effort: "low" });
  expect(el(".header-desk").textContent).toContain("Other · low");
  await click(".header-desk");
  await click("Use teammate defaults");
  expect(el(".run-row + .run-row .select-trigger").textContent).toContain("medium");
});
