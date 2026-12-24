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
const { useTicketSettings } = await import("./RunSettings");
const { TicketDesk } = await import("./TicketDesk");
const { StatusPill } = await import("../../components/StatusPill");
const { useDeskRun } = await import("./useDeskRun");
const { TicketMenu } = await import("./TicketMenu");
const { carryOn } = await import("./CarrySheet");
const { Toaster } = await import("../../components/toast");

const profile = { slug: "sample", provider: "claude", model: "opus", mainModel: "haiku", effort: "high" } as Profile;
const initial = { id: "example", teammate: "claude", updatedAt: "opened", status: "planning", conversationProvider: "claude", running: false } as Ticket;
const expected = { updatedAt: "opened", who: "claude", ai: "claude", model: null, effort: null, ultracode: null, sessionRevision: null };
const calls: unknown[] = [];
const prefix = "/api/profiles/sample/tickets/example/desk/";
let response = initial;
let conflict = false;
let failResume = false;
const asks: string[] = [];
const starts: string[] = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (init?.method === "POST") {
    calls.push([url, JSON.parse(String(init.body))]);
    if (conflict || (failResume && url.endsWith("/resume"))) return Response.json({ error: "Close settings and reopen them." }, { status: 409 });
    return Response.json(url.endsWith("/carry") ? { ticket: response } : response);
  }
  if (url === prefix.slice(0, -6)) return Response.json(response);
  if (url === "/api/plan") return Response.json({ plans: { claude: {} } });
  if (url.endsWith("/teammates")) return Response.json({ teammates: [
    { name: "claude", aiOf: "claude", runsOn: { ai: "claude", model: "sonnet", effort: "high" }, canWork: true },
    { name: "ink", aiOf: null, runsOn: { ai: "claude", model: "opus", effort: "low" }, canWork: true },
    { name: "sam", runsOn: { ai: "codex", model: "gpt-6.3-astra", effort: "medium" }, canWork: true },
  ] });
  if (url.endsWith("/options")) return Response.json({ running: false, likely: "sam", options: [{ who: "sam", canWork: true, loses: ["chrome"] }] });
  return Response.json({});
}) as unknown as typeof fetch;
setProviders([{ id: "codex", installed: true, models: [
  { id: "gpt-6.3-astra", efforts: ["medium", "high"] },
  { id: "other", efforts: ["low"], defaultEffort: "low" },
] }] as any);
function Editor({ ticket, stopping }: { ticket: Ticket; stopping: boolean }) {
  const [sheet, selectSheet] = useState<import("./TicketDesk").DeskPanel>(null);
  const settings = useTicketSettings(profile, ticket);
  const { pending, locked, changeRun, pause, resume } = useDeskRun(profile.slug, ticket, stopping, message => { throw Error(message); });
  const onOpen = () => selectSheet("switch");
  return <>
    {h(StatusPill, { ticket, paused: resume, onPick: () => {} })}
    {h(TicketMenu, { ticket, working: !!ticket.running, onInvite: () => asks.push(""), runSettings: { carryLocked: locked, onOpen, value: settings.effective.text } } as any)}
    {(resume || pause) && <button onClick={changeRun}>{resume ? "Resume" : "Pause"}</button>}
    {h(TicketDesk, { ticket, profile, slug: profile.slug, sheet, selectSheet, settings, locked,
      pausing: pending || stopping, onPause: pause ? changeRun : undefined, closeDetails() {},
      huddle: null, result: null, need: null, goalLabel: null, onGoal() {}, onOpenMeeting() {},
      onStarted() {}, hideFormPrompt: false, onError() {}, onStartWork: () => { starts.push(ticket.id); } })}
    <Toaster />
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
    [...document.querySelectorAll<HTMLElement>(el("[role=listbox]") ? "[role=option]" : "button")].find(b => b.textContent?.trim() === name || (name.startsWith("@") && b.querySelector("span:last-of-type")?.textContent === name))!;
  expect(button).toBeTruthy();
  await act(async () => button.click());
}
async function openSwitch() {
  if (!el(".run-settings-item")) await click(".more-btn");
  await click(".run-settings-item");
}
afterEach(() => {
  act(() => root.unmount());
  root = undefined!;
  document.body.innerHTML = "";
  calls.length = 0;
  conflict = failResume = false;
  asks.length = 0;
  starts.length = 0;
  response = initial;
});

test("a main ticket runs on its desk teammate's own model across the menu and picker (no main ticket model)", async () => {
  await render(initial);
  await click(".more-btn");
  expect(el(".run-settings-item").textContent).toContain("Sonnet 5.5 · high");
  await render({ ...initial, main: true, teammate: "ink" });
  expect(el(".run-settings-item").textContent).toContain("Opus 5.5 · low");
  await render({ ...initial, main: true });
  expect(el(".run-settings-item").textContent).toContain("Sonnet 5.5 · high");
  await click(".run-settings-item");
  expect(el(".run-sheet .select-trigger").textContent).toContain("Sonnet");
  await click("@ink");
  expect(el(".run-sheet .select-trigger").textContent).toContain("Opus");
  await click("@sam");
  expect(el(".run-sheet .select-trigger").textContent).toContain("GPT-6.3 Astra");
  await click(".run-row + .run-row .select-trigger");
  expect(el("[role=listbox]").textContent).not.toContain("low");
  await click("high");
  await click("@claude");
  expect(el(".run-sheet .select-trigger").textContent).toContain("Sonnet");
});

test("reset previews the teammate's model and saves inheritance after a ticket override", async () => {
  await render({ ...initial, main: true, model: "opus", effort: "low" });
  await click(".more-btn");
  expect(el(".run-settings-item").textContent).toContain("Opus 5.5 · low");
  await openSwitch();
  await click("Use defaults");
  expect(el(".run-sheet .select-trigger").textContent).toContain("Sonnet");
  expect(el(".run-row + .run-row .select-trigger").textContent).toContain("high");
  await click("Save for later");
  expect(calls).toEqual([[prefix + "settings", { who: "claude", model: null, effort: null, expected: { ...expected, model: "opus", effort: "low" } }]]);
});

test("cancel discards drafts, menu saves one named override and reopen shows full values", async () => {
  await render();
  await openSwitch();
  await click("@sam");
  expect(el(".run-sheet").textContent).toContain("GPT-6.3 Astra");
  expect(el(".run-sheet").textContent).toContain("planning chat");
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
  await click("Use defaults");
  await click(".run-sheet .select-trigger");
  await click("GPT-6.3 Astra");
  await click(".run-row + .run-row .select-trigger");
  await click("high");
  response = { ...initial, conversationProvider: null, teammate: "sam", provider: "codex", model: "gpt-6.3-astra", effort: "high" };
  await click("Hand over to @sam");
  expect(calls).toEqual([[prefix + "settings", { who: "sam", model: "gpt-6.3-astra", effort: "high", expected }]]);
  await render(response);
  await click(".more-btn");
  expect(el(".run-settings-item").textContent).toContain("GPT-6.3 Astra · high");
  await openSwitch();
  await click("Use defaults");
  await click("Save for later");
  expect(calls.at(-1)).toEqual([prefix + "settings", { who: "sam", model: null, effort: null, expected: { ...expected, who: "sam", ai: "codex", model: "gpt-6.3-astra", effort: "high" } }]);
});

const mateButton = (name: string) => [...document.querySelectorAll<HTMLButtonElement>(".ticket-mates button")].find(b => b.querySelector("span:last-of-type")?.textContent === name)!;

test("model and effort save while the ticket works and count from the next reply; only another teammate waits", async () => {
  const working = { ...initial, status: "in_progress", running: true } as Ticket;
  await render(working);
  await click(".more-btn");
  expect(el(".run-settings-item").textContent).not.toContain("Pause");
  await click(".run-settings-item");
  expect(el(".run-sheet-sub").textContent).toContain("They count from the next reply");
  expect(el(".run-sheet").textContent).not.toContain("Pause before");
  expect([mateButton("@claude").disabled, mateButton("@sam").disabled]).toEqual([false, true]);
  await click(".run-sheet .select-trigger");
  await click("Opus 5.5");
  // The run writes its ticket all the time: that is no reason to refuse.
  await render({ ...working, updatedAt: "later", sessionId: "chat" });
  expect(el(".run-sheet [role=alert]")).toBeNull();
  response = { ...working, updatedAt: "saved", model: "opus" };
  await click("Save");
  expect(calls).toEqual([[prefix + "settings", { who: "claude", model: "opus", effort: null, expected: { ...expected, updatedAt: "later",
    sessionRevision: new Bun.CryptoHasher("sha256").update("chat").digest("hex") } }]]);
  expect(el(".run-sheet")).toBeNull();
  expect(document.body.textContent).toContain("Saved. It counts from the next reply.");
  // The saved choice shows at once, still working.
  await render(response);
  await click(".more-btn");
  expect(el(".run-settings-item").textContent).toContain("Opus 5.5");
});

test("a sheet opened while it works still saves after the work ends; a choice changed elsewhere is not overwritten", async () => {
  const working = { ...initial, status: "in_progress", running: true } as Ticket;
  await render(working);
  await openSwitch();
  await click(".run-row + .run-row .select-trigger");
  await click("low");
  const ended = { ...initial, status: "review", outcome: "done", updatedAt: "ended" } as Ticket;
  await render(ended);
  expect(el(".run-sheet [role=alert]")).toBeNull();
  await render({ ...ended, updatedAt: "elsewhere", model: "opus" });
  expect(el(".run-sheet [role=alert]").textContent).toContain("changed");
  await render(ended);
  response = { ...ended, effort: "low" };
  await click("Save for later");
  expect(calls).toEqual([[prefix + "settings", { who: "claude", model: null, effort: "low", expected: { ...expected, updatedAt: "ended" } }]]);
});

test("another teammate waits for a pause, resume is separate for either pause marker", async () => {
  const working = { ...initial, running: true };
  response = { ...working, ticketPaused: true };
  await render(working);
  await expect(carryOn(profile.slug, working, "sam")).rejects.toThrow("Pause");
  await openSwitch();
  expect(mateButton("@sam").disabled).toBe(true);
  expect(calls).toEqual([]);
  await click("Pause to switch teammate");
  await render(response, true);
  expect(mateButton("@sam").disabled).toBe(true);
  expect(document.body.textContent).not.toContain("Resume");
  await render({ ...response, running: false });
  expect(mateButton("@sam").disabled).toBe(false);
  await click('.run-sheet [aria-label="Close"]');
  expect(document.body.textContent).toContain("Resume");
  await render({ ...initial, status: "review", outcome: "done" });
  expect(el(".status-pill").textContent).toBe("Need me");
  expect(document.body.textContent).not.toContain("Resume");
  await render({ ...initial, status: "review", outcome: "stopped" });
  expect(el(".status-pill").textContent).toBe("Paused");
  expect(calls).toEqual([[prefix + "pause", {}]]);
  await click("Resume");
  expect(calls).toEqual([[prefix + "pause", {}], [prefix + "resume", {}]]);
});

test("a ticket waiting on a meeting has no run to pause; its model can change, its teammate can't", async () => {
  await render({ ...initial, status: "in_progress", autoHuddle: { state: "live" } });
  await openSwitch();
  expect(mateButton("@sam").disabled).toBe(true);
  expect(el(".run-sheet .select-trigger")).toBeTruthy();
  expect([...document.querySelectorAll("button")].some(b => b.textContent?.startsWith("Pause"))).toBe(false);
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
  await render({ ...initial, status: "review", sessionId: "private", sessionStarted: true, effort: "ultracode" });
  await openSwitch();
  await render({ ...initial, status: "review", updatedAt: "later", teammate: "ink", effort: "medium" });
  conflict = true;
  await click("Save for later");
  expect(el(".run-sheet [role=alert]").textContent).toContain("reopen");
  expect(calls).toEqual([[prefix + "settings", { who: "claude", model: null, effort: "xhigh",
    expected: { ...expected, sessionRevision: new Bun.CryptoHasher("sha256").update("private").digest("hex"), effort: "ultracode" } }]]);
});

test("a restricted model previews the inherited fallback, saves, reloads and resets", async () => {
  const sam = { ...initial, teammate: "sam", conversationProvider: "codex" } as Ticket;
  await render(sam);
  await openSwitch();
  await click(".run-sheet .select-trigger");
  await click("Other");
  expect(el(".run-row + .run-row .select-trigger").textContent).toContain("low");
  await click("Save for later");
  expect(calls).toEqual([[prefix + "settings", { who: "sam", model: "other", effort: null,
    expected: { ...expected, who: "sam", ai: "codex" } }]]);
  await render({ ...sam, model: "other", effort: "low" });
  await click(".more-btn");
  expect(el(".run-settings-item").textContent).toContain("Other · low");
  await openSwitch();
  await click("Use defaults");
  expect(el(".run-row + .run-row .select-trigger").textContent).toContain("medium");
});


test("Invite opens the guest list without writing or changing the desk", async () => {
  await render();
  await click(".more-btn");
  await click("Invite a guest");
  expect(asks).toEqual([""]);
  expect(calls).toEqual([]);
});

test("a paused switch saves overrides before resuming and reports partial failure", async () => {
  await render({ ...initial, status: "review", outcome: "stopped" });
  await openSwitch();
  await click("@sam");
  await click(".run-sheet .select-trigger");
  await click("Other");
  response = { ...initial, status: "review", teammate: "sam", outcome: "stopped", model: "other" };
  failResume = true;
  await click("Switch and start with @sam");
  expect(calls).toEqual([[prefix + "settings", { who: "sam", model: "other", effort: null, expected }], [prefix + "resume", {}]]);
  expect(el(".run-sheet [role=alert]").textContent).toContain("Settings saved");
  expect(el(".ticket-save")).toBeNull();
});

const reviewed = { ...initial, status: "review", outcome: "done" } as Ticket;
test("an idle chat can carry on immediately only with teammate defaults", async () => {
  response = reviewed;
  await render(reviewed);
  await openSwitch();
  await click("@sam");
  await click("Switch and start with @sam");
  expect(calls).toEqual([[prefix + "carry", { who: "sam" }]]);
});

test("a changed ticket cannot start from an old choice", async () => {
  await render(reviewed);
  await openSwitch();
  await click("@sam");
  await render({ ...reviewed, updatedAt: "later" });
  expect(el(".ticket-save .primary").disabled).toBe(true);
  expect(calls).toEqual([]);
});

test("a handoff checks for changes even before a live update arrives", async () => {
  response = reviewed;
  await render(reviewed);
  await openSwitch();
  await click("@sam");
  response = { ...reviewed, sessionId: "another" };
  await click("Switch and start with @sam");
  expect(el(".run-sheet [role=alert]").textContent).toContain("changed");
  expect(calls).toEqual([]);
});

test("empty desks keep sign-in available", async () => {
  await render({ ...initial, desk: { who: null, state: "empty" } });
  await click("Sign in");
  expect(el(".dk-sheet").textContent).toContain("Sign in");
  expect(el(".run-sheet")).toBeNull();
  expect(calls).toEqual([]);
});

test("a visiting teammate appears by handle in the desk header", async () => {
  const { BotNames } = await import("../../hooks/botNames");
  const id = "a".repeat(32);
  const ticket: Ticket = { ...initial, desk: { who: "pip", state: "need", visiting: [id] } };
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(
    <BotNames.Provider value={key => key === id ? "mira" : key}>
      <Editor ticket={ticket} stopping={false} />
    </BotNames.Provider>,
  ));
  expect(el(".dk-people").textContent).toContain("@mira is visiting");
});

const buttons = () => [...document.querySelectorAll<HTMLButtonElement>(".run-sheet button")].map(b => b.textContent?.trim());

test("in Planning the main button hands over without starting, and says so", async () => {
  await render();
  await openSwitch();
  await click("@sam");
  const sheet = el(".run-sheet").textContent!;
  expect(sheet).toContain("@sam gets a new chat that starts with the plan. The planning chat with @claude stays on the ticket. Nothing starts until you press Start work.");
  expect(buttons()).toContain("Hand over and start work");
  expect(buttons()).not.toContain("Save for later");
  expect(buttons().some(b => b?.startsWith("Switch and start"))).toBe(false);
  expect(el(".ticket-save .primary").textContent).toBe("Hand over to @sam");
  response = { ...initial, teammate: "sam", conversationProvider: "codex" };
  await click("Hand over to @sam");
  expect(calls).toEqual([[prefix + "settings", { who: "sam", model: null, effort: null, expected }]]);
  expect(starts).toEqual([]);
  expect(el(".run-sheet")).toBeNull();
  expect(document.body.textContent).toContain("@sam has the ticket. It stays in Planning until you press Start work.");
});

test("in Planning Hand over and start work saves, then starts work like Start work, also with a changed model", async () => {
  await render();
  await openSwitch();
  await click("@sam");
  await click(".run-sheet .select-trigger");
  await click("Other");
  expect(buttons()).toContain("Hand over and start work");
  response = { ...initial, teammate: "sam", conversationProvider: "codex", model: "other" };
  await click("Hand over and start work");
  expect(calls).toEqual([[prefix + "settings", { who: "sam", model: "other", effort: null, expected }]]);
  expect(starts).toEqual(["example"]);
  expect(el(".run-sheet")).toBeNull();
});

test("in Planning picking the current teammate keeps the normal choice, with no hand-over buttons", async () => {
  await render();
  await openSwitch();
  await click("@sam");
  await click("@claude");
  expect(buttons()).toContain("Save for later");
  expect(buttons().some(b => b?.startsWith("Hand over"))).toBe(false);
  expect(el(".run-sheet").textContent).not.toContain("Nothing starts until");
});

test("the desk's carry on in Planning tells that nothing starts until Start work", async () => {
  response = { ...initial, teammate: "sam", conversationProvider: "codex" };
  await render({ ...initial, desk: { who: "claude", state: "pick" } });
  await click("Let @sam carry on");
  expect(calls).toEqual([[prefix + "carry", { who: "sam" }]]);
  expect(document.body.textContent).toContain("@sam has the ticket. It stays in Planning until you press Start work.");
});
