// The three screens where a teammate comes in, in a browser-like page (happy-dom): setup with only one AI signed in and
// with two, "Who joins next?" from the gallery and for someone new, and "Who starts at the desk".
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import type { Teammate, Teammates } from "../../lib/api/types/huddle";
import { uploadOnFetch } from "../../lib/uploadOnFetch";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
(globalThis as { EventSource?: unknown }).EventSource ??= class { onmessage = null; onerror = null; onopen = null; addEventListener() {} close() {} };
// Reduced motion: faces are flat and swap at once.
window.matchMedia = ((q: string) => ({ matches: q.includes("reduced-motion"), media: q, addEventListener() {}, removeEventListener() {} })) as never;

const answers: Record<string, unknown> = {};
const reads: string[] = [];
let sent: { method: string; path: string; body: any }[] = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const path = String(url).replace(/^https?:\/\/[^/]+/, ""), method = init?.method ?? "GET";
  if (method !== "GET") sent.push({ method, path, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
  if (method === "GET") reads.push("GET " + path);
  const mock = answers[`${method} ${path}`];
  const answer = await (typeof mock === "function" ? mock() : mock);
  if (answer instanceof Response) return answer.clone();
  return new Response(JSON.stringify(answer ?? {}), { headers: { "content-type": "application/json" } });
}) as never;

uploadOnFetch();
const { act, createElement, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { FirstTeammate } = await import("./FirstTeammate");
const { AddTeammate } = await import("./AddTeammate");
const { WhoStarts } = await import("../board/WhoStarts");
const { setProviders } = await import("../../hooks/useProviders");

let unmount: (() => void) | null = null;
afterEach(() => { unmount?.(); unmount = null; document.body.innerHTML = ""; sent = []; reads.length = 0; for (const k of Object.keys(answers)) delete answers[k]; });
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function render(el: ReturnType<typeof createElement>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(el); });
  await settle();
  unmount = () => act(() => root.unmount());
}
const button = (text: string | RegExp) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => {
  const says = b.getAttribute("aria-label") ?? b.textContent ?? "";
  return typeof text === "string" ? says === text : text.test(says);
})!;
const click = async (el: HTMLElement) => { await act(async () => { el.click(); }); await settle(); };
const type = async (el: HTMLInputElement | HTMLTextAreaElement, v: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
/** Everything a person can see or hear on the page. */
const words = () => document.body.textContent + [...document.querySelectorAll("*")].map((e) => ["aria-label", "title", "placeholder", "value"].map((a) => e.getAttribute(a) ?? "").join(" ")).join(" ");

const NAMES = { claude: "Claude", codex: "Codex", gemini: "Gemini", grok: "Grok" };
const ais = (...ready: string[]) => Object.entries(NAMES).map(([id, name]) => ({ id, name, ready: ready.includes(id), canRun: ready.includes(id), why: ready.includes(id) ? null : "Not installed", atLimit: false, resetAt: null, models: [{ id: `${id}-1`, label: `${name} One`, default: true, efforts: [] }], efforts: [] }));
const entry = (name: string, o = {}) => ({ name, prompt: `The ${name} prompt`, about: `Does ${name}`, avatar: null, mode: "tagged", workspace: "shared", lead: false, canEdit: name === "engineer", provider: "claude", model: null, effort: null, standIn: null, have: null, ...o });
const gallery = (provider: string, ready: string[], entries: unknown[] = []) => ({ default: { provider, model: null, effort: null, reason: "" }, ais: ais(...ready), entries });
const mate = (name: string, ai: string, o: Partial<Teammate> = {}) => ({ name, label: name[0].toUpperCase() + name.slice(1), does: "", face: null, runsOn: { ai, aiName: ai, model: null, effort: null, modelLabel: ai }, aiOf: ai, isDefault: false, canWork: true, restsTill: null, why: null, ...o }) as unknown as Teammate;
const providers = (...ready: string[]) => setProviders(Object.entries(NAMES).map(([id, name]) => ({ id, name, installed: ready.includes(id), signedIn: ready.includes(id), models: [], capabilities: {} })) as never);

const listPath = "GET /api/profiles/b/teammates";
const galleryPath = "GET /api/profiles/b/teammate-gallery";
const unavailable = () => new Response('{"error":"Unavailable"}', { status: 503 });
const emptyTeam = { teammates: [], default: null, needsFirst: true };
const nameField = () => document.querySelector<HTMLInputElement>("input.jn-name")!;

for (const failures of [[listPath], [galleryPath], [listPath, galleryPath]]) {
  test(`retry only failed reads: ${failures}`, async () => {
    answers[listPath] = emptyTeam;
    answers[galleryPath] = gallery("codex", ["codex"]);
    for (const path of failures) answers[path] = unavailable();
    await render(createElement(AddTeammate, { slug: "b", onClose() {} }));
    expect(document.querySelector(".jn-in")!.textContent).toContain("Try again");
    reads.length = 0;
    await click(button("Try again"));
    expect(reads.sort()).toEqual([...failures].sort());
    expect(document.activeElement === button("Try again")).toBe(true);
    answers[listPath] = emptyTeam;
    answers[galleryPath] = gallery("codex", ["codex"]);
    await click(button("Try again"));
    expect(nameField()).toBeTruthy();
    expect(document.activeElement === nameField()).toBe(true);
    expect(sent).toEqual([]);
  });
}

test("a late gallery retry cannot replace another board's choices", async () => {
  answers[listPath] = emptyTeam;
  answers[galleryPath] = unavailable();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  unmount = () => act(() => root.unmount());
  const show = async (slug: string) => {
    await act(async () => { root.render(createElement(AddTeammate, { slug, onClose() {} })); });
    await settle();
  };
  await show("b");
  let finish!: (g: unknown) => void;
  answers[galleryPath] = new Promise(resolve => { finish = resolve; });
  const retry = button("Try again");
  await click(retry);
  await click(retry);
  expect(reads.filter(p => p === galleryPath)).toHaveLength(2);
  expect(document.body.textContent).toContain("Trying again");
  answers["GET /api/profiles/c/teammates"] = emptyTeam;
  answers["GET /api/profiles/c/teammate-gallery"] = gallery("claude", ["claude"], [entry("engineer")]);
  await show("c");
  await act(async () => finish(gallery("codex", ["codex"])));
  await settle();
  expect(nameField().value).toBe("Engineer");
});

for (const setup of [true, false]) {
  const open = async () => {
    let closed = 0;
    providers("codex", "claude");
    answers[listPath] = emptyTeam;
    answers[galleryPath] = gallery("codex", ["codex", "claude"], [entry("engineer")]);
    const props = { slug: "b", onClose() { closed++; } };
    await render(setup ? createElement(FirstTeammate, { ...props, onMade() {}, onStarted() {} }) : createElement(AddTeammate, props));
    return () => closed;
  };
  test(`an available automatic face is not an unsaved change (first: ${setup})`, async () => {
    let closed = 0;
    providers("codex");
    answers[listPath] = emptyTeam;
    answers[galleryPath] = { ...gallery("codex", ["codex"], [entry("engineer")]),
      faces: { unknown: { animal: "lion", tile: "sky" }, monkey: { animal: "monkey", tile: "black" } } };
    const props = { slug: "b", onClose() { closed++; } };
    await render(setup ? createElement(FirstTeammate, { ...props, onMade() {}, onStarted() {} }) : createElement(AddTeammate, props));
    expect(document.querySelector('.jn-faces [aria-checked="true"]')?.getAttribute("aria-label")).toBe(setup ? "Lion" : "Monkey");
    await escapeDraft();
    expect(closed).toBe(1);
  });
  test(`an earlier gallery success arriving last stays ignored (first: ${setup})`, async () => {
    providers("codex");
    answers[listPath] = emptyTeam;
    let finish!: (r: Response) => void;
    const late = new Promise<Response>(resolve => { finish = resolve; });
    let calls = 0;
    answers[galleryPath] = () => ++calls === 1 ? late : unavailable();
    const props = { slug: "b", onClose() {} };
    await render(createElement(StrictMode, null, setup
      ? createElement(FirstTeammate, { ...props, onMade() {}, onStarted() {} }) : createElement(AddTeammate, props)));
    expect(!!button("Try again")).toBe(true);
    await act(async () => finish(Response.json(gallery("codex", ["codex"]))));
    await settle();
    expect(!!button("Try again")).toBe(true);
    expect(!!nameField()).toBe(false);
  });
  test(`the AI sheet closes first and changing only the AI guards setup (first: ${setup})`, async () => {
    const closed = await open();
    await click(button("Change"));
    await escapeDraft();
    expect(closed()).toBe(0);
    expect(button("Discard")).toBeUndefined();
    await click(button("Change"));
    const other = [...document.querySelectorAll<HTMLButtonElement>(setup ? ".jn-ai .dk-opt" : ".ro-model")]
      .find(b => b.textContent?.includes("Claude"))!;
    await click(other);
    if (!setup) await click(button("Done"));
    await escapeDraft();
    expect(closed()).toBe(0);
    await click(button("Discard"));
    expect(closed()).toBe(1);
  });
  test(`face and ${setup ? "name" : "role"} guard separately`, async () => {
    const closed = await open();
    const originalName = document.querySelector<HTMLInputElement>("input.jn-name")?.value ?? "";
    const original = document.querySelector<HTMLButtonElement>('.jn-faces [aria-checked="true"]')!;
    await click(document.querySelector<HTMLButtonElement>('.jn-faces [aria-checked="false"]')!);
    await escapeDraft();
    expect(closed()).toBe(0);
    await click(button(/^Cancel/));
    await click(original);
    if (setup) await type(document.querySelector<HTMLInputElement>("input.jn-name")!, "Fern");
    else await click(button(/^Someone new/));
    await escapeDraft();
    expect(closed()).toBe(0);
    await click(button(/^Cancel/));
    if (setup) await type(document.querySelector<HTMLInputElement>("input.jn-name")!, originalName);
    else await click(button(/^Engineer/));
    await escapeDraft();
    expect(closed()).toBe(1);
  });
  test(`one delayed Welcome succeeds once (first: ${setup})`, async () => {
    const closed = await open();
    const path = "/api/profiles/b/" + (setup ? "teammates/first" : "huddle-presets");
    let finish!: (result: unknown) => void;
    answers["POST " + path] = new Promise(resolve => { finish = resolve; });
    await click(button(/^Welcome/));
    await click(button(/^Welcome/));
    await escapeDraft();
    expect(closed()).toBe(0);
    expect(sent).toEqual([{ method: "POST", path, body: setup ? { ai: "codex", name: "Codex", also: [] } : {
      name: "engineer", label: "Engineer", provider: "codex", model: null, effort: null, scope: "global",
      prompt: "The engineer prompt", gallery: "engineer", mode: "tagged", lead: false, canEdit: true, workspace: "shared",
    } }]);
    await act(async () => finish({ default: "codex", teammates: [mate("codex", "codex", { isDefault: true })] }));
    await settle();
    expect(closed()).toBe(setup ? 0 : 1);
    if (setup) expect(button("Go to the board")).toBeTruthy();
  });
  test(`name alone guards exit until reverted (first: ${setup})`, async () => {
    const closed = await open();
    const field = nameField(), original = field.value;
    field.focus();
    await type(field, "Rowan");
    await escapeDraft();
    expect(closed()).toBe(0);
    await click(button(/^Cancel/));
    expect(document.activeElement === field).toBe(true);
    expect(field.value).toBe("Rowan");
    await type(field, original);
    await escapeDraft();
    expect(closed()).toBe(1);
  });
  test(`protect a pending Welcome and keep failed edits (first: ${setup})`, async () => {
    const closed = await open();
    const path = "/api/profiles/b/" + (setup ? "teammates/first" : "huddle-presets");
    let fail!: (r: Response) => void;
    answers["POST " + path] = new Promise<Response>(resolve => { fail = resolve; });
    await type(nameField(), "Rowan");
    await click(button(/^Welcome Rowan/));
    await escapeDraft();
    expect(closed()).toBe(0);
    expect(button("Discard")).toBeUndefined();
    expect(nameField().closest("fieldset[disabled][inert]")).toBeTruthy();
    await click(button(/^Welcome Rowan/));
    expect(sent.map(r => [r.method, r.path])).toEqual([["POST", path]]);
    if (setup) expect(sent[0].body).toEqual({ ai: "codex", name: "Rowan", also: [] });
    if (!setup) answers[listPath] = unavailable();
    await act(async () => fail(unavailable()));
    await settle();
    expect(nameField().value).toBe("Rowan");
    expect(nameField().closest("fieldset[disabled]")).toBeNull();
    if (!setup) {
      answers[listPath] = emptyTeam;
      await click(button("Try again"));
      expect(nameField().value).toBe("Rowan");
      expect(document.body.textContent).toContain("Unavailable");
    }
    await escapeDraft();
    await click(button("Discard"));
    expect(closed()).toBe(1);
  });
}

async function firstDraft() {
  providers("codex");
  answers["GET /api/profiles/b/teammate-gallery"] = gallery("codex", ["codex"]);
  answers["POST /api/profiles/b/teammates/first"] = { default: "codex", needsFirst: false, teammates: [mate("codex", "codex", { isDefault: true })] };
  let closes = 0;
  await render(createElement(FirstTeammate, { slug: "b", onMade() {}, onStarted() {}, onClose() { closes++; } }));
  await click(button("Welcome Codex"));
  return { field: document.querySelector<HTMLInputElement>(".jn-field input")!, closes: () => closes };
}

async function escapeDraft() {
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
}

test("first draft survives Escape and cancel, then explicit discard closes once", async () => {
  const { field, closes } = await firstDraft();
  field.focus();
  await type(field, "  Review this  ");
  await escapeDraft();
  expect(closes()).toBe(0);
  await click(button(/^Cancel/));
  expect(document.activeElement === field).toBe(true);
  expect(field.value).toBe("  Review this  ");
  await click(button("Go to the board"));
  expect(closes()).toBe(0);
  await click(button("Discard"));
  expect(closes()).toBe(1);
  expect(sent.some(r => r.path.endsWith("/tickets"))).toBe(false);
});

test("first draft protects a picked idea until cleared", async () => {
  const { field, closes } = await firstDraft();
  await click(button("Find one small thing to fix, and fix it"));
  await click(button("Go to the board"));
  expect(closes()).toBe(0);
  await click(button(/^Cancel/));
  await type(field, "   ");
  await click(button("Go to the board"));
  expect(closes()).toBe(1);
});

test("first draft waits for a single start and restores protection on failure", async () => {
  const { field, closes } = await firstDraft();
  let fail!: (response: Response) => void;
  answers["POST /api/profiles/b/tickets"] = new Promise<Response>(resolve => { fail = resolve; });
  await type(field, "  Retry me ");
  await click(button("Start"));
  await escapeDraft();
  await click(button("Go to the board"));
  expect(closes()).toBe(0);
  expect(button("Discard")).toBeUndefined();
  expect(field.disabled).toBe(true);
  await act(async () => { field.form!.dispatchEvent(new Event("submit", { bubbles: true })); });
  expect(sent.filter(r => r.path.endsWith("/tickets"))).toHaveLength(1);
  await act(async () => { fail(new Response('{"error":"Try later"}', { status: 400 })); });
  await settle();
  expect(field.value).toBe("  Retry me ");
  expect(field.disabled).toBe(false);
  await escapeDraft();
  expect(button("Discard")).toBeDefined();
  expect(closes()).toBe(0);
});

test("setup with only Codex: filled in, one tap makes it, then a first ticket; Claude is named nowhere", async () => {
  providers("codex");
  answers["GET /api/profiles/b/teammate-gallery"] = gallery("codex", ["codex"]);
  answers["POST /api/profiles/b/teammates/first"] = { default: "codex", needsFirst: false, teammates: [mate("codex", "codex", { isDefault: true })] };
  answers["POST /api/profiles/b/tickets"] = { id: "t_1", title: "Find one small thing to fix, and fix it" };
  let started = 0, done = 0;
  await render(createElement(FirstTeammate, { slug: "b", step: true, onMade: () => {}, onStarted: () => { started++; }, onClose: () => { done++; } }));
  expect(words()).not.toMatch(/claude/i);
  // Welcome gives a first teammate on Codex the board's jobs too, so the screen says so before the tap.
  for (const job of ["Starts at every new ticket", "Tells you when something needs you", "Writes ticket titles and notes"]) expect(document.body.textContent).toContain(job);
  await click(button("Welcome Codex"));
  expect(sent[0]).toEqual({ method: "POST", path: "/api/profiles/b/teammates/first", body: { ai: "codex", name: "Codex", also: [] } });
  expect(document.body.textContent).toContain("Give Codex a first ticket");
  await click(button("Find one small thing to fix, and fix it"));
  await click(button("Start"));
  expect(sent.at(-1)).toMatchObject({ path: "/api/profiles/b/tickets", body: { status: "ready", teammate: "codex", title: "Find one small thing to fix, and fix it" } });
  expect(started).toBe(1);
  expect(words()).not.toMatch(/claude/i);
  await click(button("Go to the board"));
  expect(done).toBe(1);
});

test("setup with two AIs: only the chosen bot joins; a name that can't be used says so", async () => {
  providers("claude", "codex");
  answers["GET /api/profiles/b/teammate-gallery"] = gallery("claude", ["claude", "codex"]);
  answers["POST /api/profiles/b/teammates/first"] = { default: "rusty", needsFirst: false, teammates: [mate("rusty", "claude", { isDefault: true }), mate("codex", "codex")] };
  await render(createElement(FirstTeammate, { slug: "b", onMade: () => {}, onStarted: () => {}, onClose: () => {} }));
  expect(button("Welcome Claude")).toBeTruthy();
  expect(document.body.textContent).toContain("Tells you when something needs you");
  const name = document.querySelector<HTMLInputElement>("input.jn-name")!;
  await type(name, "Gemini");
  expect(document.body.textContent).toContain("@gemini is kept for Gemini");
  expect(button("Welcome Gemini").disabled).toBe(true);
  await type(name, "Rusty");
  expect(document.querySelector(".jn-door")).toBeNull();
  await click(button("Welcome Rusty"));
  expect(sent[0].body).toEqual({ ai: "claude", name: "Rusty", also: [] });
});

test("setup with nobody signed in: the free desk, the ways to sign in, and a look around first", async () => {
  providers();
  answers["GET /api/profiles/b/teammate-gallery"] = gallery("claude", []);
  let done = 0;
  await render(createElement(FirstTeammate, { slug: "b", onMade: () => {}, onStarted: () => {}, onClose: () => { done++; } }));
  expect(document.body.textContent).toContain("Who should sit here?");
  expect(button(/^Welcome/)).toBeUndefined();
  await click(button("Install Codex"));
  expect(button("Check again")).toBeTruthy();
  // Signed in meanwhile: they sit down.
  answers["GET /api/profiles/b/teammate-gallery"] = gallery("codex", ["codex"]);
  await click(button("Check again"));
  expect(button("Welcome Codex")).toBeTruthy();
  unmount?.(); unmount = null;
  answers["GET /api/profiles/b/teammate-gallery"] = gallery("claude", []);
  await render(createElement(FirstTeammate, { slug: "b", onMade: () => {}, onStarted: () => {}, onClose: () => { done++; } }));
  await click(button("Look around the board first"));
  expect(done).toBe(1);
});

test("Who joins next? saves the gallery's instructions and jobs, on another AI than the first teammate's", async () => {
  providers("claude", "codex");
  answers["GET /api/profiles/b/teammate-gallery"] = gallery("claude", ["claude", "codex"], [entry("engineer"), entry("qa"), entry("designer", { have: { name: "designer", scope: "global" } })]);
  answers["GET /api/profiles/b/teammates"] = { default: "claude", needsFirst: false, teammates: [mate("claude", "claude", { isDefault: true }), mate("designer", "claude")] } satisfies Teammates;
  const joined: (string | null)[] = [];
  await render(createElement(AddTeammate, { slug: "b", onClose: () => {}, onJoined: (n) => joined.push(n) }));
  expect(document.body.textContent).toContain("so they can carry on when @claude rests");
  await click(button(/^Engineer/));
  await click(button("Welcome Engineer"));
  expect(sent[0]).toMatchObject({ path: "/api/profiles/b/huddle-presets", body: { name: "engineer", label: "Engineer", provider: "codex", prompt: "The engineer prompt", gallery: "engineer", canEdit: true, mode: "tagged", scope: "global" } });
  expect(joined).toEqual(["engineer"]);
});

test("the first one to join gets no Undo (nobody could take over), a later one does", async () => {
  const toasts = await import("../../components/toast");
  for (const first of [true, false]) {
    providers("claude");
    answers["GET /api/profiles/b/teammate-gallery"] = gallery("claude", ["claude"], [entry("qa")]);
    answers["GET /api/profiles/b/teammates"] = first ? { default: null, needsFirst: true, teammates: [] } : { default: "claude", needsFirst: false, teammates: [mate("claude", "claude", { isDefault: true })] };
    await render(createElement("div", null, createElement(AddTeammate, { slug: "b", onClose: () => {} }), createElement(toasts.Toaster)));
    await click(button(/^QA/i));
    await click(button(/^Welcome/));
    const newest = [...document.querySelectorAll(".toast")].at(-1)!;
    expect(newest.textContent).toContain("@qa joined. Call them over");
    expect(!!newest.querySelector(".toast-action")).toBe(!first);
    unmount?.(); unmount = null;
  }
});

test("Someone new needs a line about what they do", async () => {
  providers("codex");
  answers["GET /api/profiles/b/teammate-gallery"] = gallery("codex", ["codex"], [entry("qa")]);
  answers["GET /api/profiles/b/teammates"] = { default: "codex", needsFirst: false, teammates: [mate("codex", "codex", { isDefault: true })] };
  await render(createElement(AddTeammate, { slug: "b", onClose: () => {} }));
  await click(button(/^Someone new/));
  await click(button("Welcome Lily"));
  expect(sent).toEqual([]);
  expect(document.body.textContent).toContain("Say what they do first.");
  await type(document.querySelector("textarea")!, "Writes our release notes.");
  await click(button("Welcome Lily"));
  expect(sent[0].body).toMatchObject({ name: "lily", label: "Lily", does: "Writes our release notes.", provider: "codex" });
  expect(sent[0].body.prompt).toContain("Writes our release notes");
  expect(words()).not.toMatch(/claude/i);
});

test("Who starts: an empty seat opens setup, one teammate offers Add, many offer All with a search", async () => {
  const went: string[] = [];
  const on = { asks: false, onPick: (m: Teammate) => went.push(m.name), onAdd: () => went.push("+add"), onSetup: () => went.push("+setup") };
  await render(createElement(WhoStarts, { mates: { default: null, needsFirst: true, teammates: [] }, picked: null, ...on }));
  await click(button(/Nobody here yet/));
  unmount?.(); unmount = null;
  const a = mate("claude", "claude", { isDefault: true });
  await render(createElement(WhoStarts, { mates: { default: "claude", needsFirst: false, teammates: [a] }, picked: a, ...on }));
  await click(button(/Add$/));
  unmount?.(); unmount = null;
  const many = [a, ...Array.from({ length: 21 }, (_, i) => mate(`m${i}`, "codex"))];
  await render(createElement(WhoStarts, { mates: { default: "claude", needsFirst: false, teammates: many }, picked: a, ...on }));
  expect(document.querySelectorAll("[role=radio]")).toHaveLength(6);
  await click(button(/All$/));
  await type(document.querySelector<HTMLInputElement>("input[type=search]")!, "m20");
  expect(document.querySelectorAll(".who-list button")).toHaveLength(1);
  await click(document.querySelector<HTMLButtonElement>(".who-list button")!);
  expect(went).toEqual(["+setup", "+add", "m20"]);
});

for (const start of [false, true]) for (const override of [false, true]) {
  test(`New ticket: ${start ? "start" : "save"} with ${override ? "a one-off pick" : "the board default"}`, async () => {
    const { NewTicketDialog } = await import("../board/NewTicketDialog");
    answers["GET /api/profiles/demo/commands"] = []; answers["GET /api/snippets?profile=demo"] = [];
    providers("claude", "codex");
    const mates = { default: "codex", needsFirst: false, teammates: [mate("claude", "claude"), mate("codex", "codex", { isDefault: true })] };
    const created: { teammate?: string; status: string }[] = [];
    await render(createElement(NewTicketDialog, {
      slug: "demo", mates, onClose() {}, onAddMate() {}, onSetup() {},
      async onCreate(input) { created.push(input); },
    }));
    const note = document.querySelector<HTMLTextAreaElement>("#new-ticket-note")!;
    expect(note.value).toBe("");
    expect(button(/^Save for later/).disabled).toBe(true);
    expect(button(/^Ask @codex/).disabled).toBe(true);
    expect(words()).not.toMatch(/Snippet|Skill|# Tag|Part of|Add to a feature|Use defaults|Continue a Claude Code chat/);
    const title = document.querySelector<HTMLInputElement>("#new-ticket-title")!;
    expect(title?.required).toBe(true);
    expect(note.hasAttribute("aria-required")).toBe(false);
    await type(title, "   ");
    expect(button(/^Save for later/).disabled).toBe(true);
    await type(note, "Line one\n\nLine two");
    title.focus();
    await type(title, " Test ");
    title.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(document.activeElement === note).toBe(true);
    expect(created).toHaveLength(0);
    expect(document.querySelectorAll(".who-starts")).toHaveLength(1);
    if (override) await click(button(/@claude$/));
    if (start && override) await click(button("Just do it"));
    await click(button(start ? (override ? /^Start with @claude/ : /^Ask @codex/) : /^Save for later/));
    expect(created[0]).toMatchObject({ title: "Test", body: "Line one\n\nLine two", mode: start && override ? "auto" : "interview" });
    expect(created).toHaveLength(1);
    expect(created[0].teammate).toBe(override ? "claude" : undefined);
    expect(created[0].status).toBe(start ? (override ? "ready" : "planning") : "backlog");
  });
}

for (const start of ["now", "later", "waits"] as const) {
  test(`New ticket: only a link (${start})`, async () => {
    const { NewTicketDialog } = await import("../board/NewTicketDialog");
    answers["GET /api/profiles/demo/commands"] = []; answers["GET /api/snippets?profile=demo"] = [];
    providers("claude");
    const claude = mate("claude", "claude", { isDefault: true, ...(start === "waits" && { canWork: false, why: "Not signed in" }) });
    const created: unknown[] = [];
    await render(createElement(NewTicketDialog, {
      slug: "demo", mates: { default: "claude", needsFirst: false, teammates: [claude] }, onClose() {}, onAddMate() {}, onSetup() {},
      async onCreate(input) { created.push(input); },
    }));
    const title = document.querySelector<HTMLInputElement>("#new-ticket-title")!;
    const url = "https://respondio.slack.com/archives/D01/p17";
    const note = () => document.querySelector(".new-ticket-link")!.textContent;
    await type(title, "Help me reply");
    await click(button("Just do it"));
    expect(note()).toBe("");
    await type(title, ` ${url} `);
    expect(note()).toBe("Slack link. @claude reads it, names the ticket and suggests what to do.");
    expect(button("Just do it")).toBeUndefined();
    // A title again: the choice comes back as it was.
    await type(title, `Help me reply ${url}`);
    expect(note()).toBe("");
    expect(button("Just do it").getAttribute("aria-checked")).toBe("true");
    await type(title, url);
    await type(document.querySelector<HTMLTextAreaElement>("#new-ticket-note")!, "Say no politely");
    expect(note()).toBe("Slack link. @claude reads it, names the ticket and does what you wrote.");
    await click(button(start === "later" ? /^Save for later/ : start === "waits" ? /^Wait for @claude/ : /^Read it with @claude/));
    expect(created).toEqual([{
      title: "Slack link", body: `${url}\n\nSay no politely`, mode: "interview", fromLink: url,
      status: start === "now" ? "planning" : start === "later" ? "backlog" : "ready",
    }]);
  });
}

for (const start of ["now", "later", "waits"] as const) {
  test(`New ticket: only a picture (${start})`, async () => {
    const { NewTicketDialog } = await import("../board/NewTicketDialog");
    answers["GET /api/profiles/demo/commands"] = []; answers["GET /api/snippets?profile=demo"] = [];
    const url = `/api/attachments/${"a".repeat(32)}.png`;
    answers["POST /api/attachments"] = { url };
    providers("claude");
    const claude = mate("claude", "claude", { isDefault: true, ...(start === "waits" && { canWork: false, why: "Not signed in" }) });
    const created: unknown[] = [];
    await render(createElement(NewTicketDialog, {
      slug: "demo", mates: { default: "claude", needsFirst: false, teammates: [claude] }, onClose() {}, onAddMate() {}, onSetup() {},
      async onCreate(input) { created.push(input); },
    }));
    const title = document.querySelector<HTMLInputElement>("#new-ticket-title")!;
    const note = () => document.querySelector(".new-ticket-link")!.textContent;
    const later = () => button(/^Save for later/) as HTMLButtonElement;
    expect(later().disabled).toBe(true);
    // Pasted while the caret is still in the title. Text copied together with a picture stays text.
    const paste = async (text: string) => {
      const e = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
        clipboardData: { files: [new File(["x"], "a.png", { type: "image/png" })], getData: () => text },
      });
      await act(async () => { title.dispatchEvent(e); await new Promise((r) => setTimeout(r, 20)); });
      return e.defaultPrevented;
    };
    expect(await paste("a cell")).toBe(false);
    expect(later().disabled).toBe(true);
    expect(await paste("")).toBe(true);
    expect(later().disabled).toBe(false);
    expect(note()).toBe("@claude looks at the picture, names the ticket and suggests what to do.");
    expect(button("Just do it")).toBeUndefined();
    // A typed title: an ordinary ticket. A link: a link ticket.
    await type(title, "Fix it");
    expect(note()).toBe("");
    expect(button("Just do it")).toBeDefined();
    await type(title, "https://a.b/c");
    expect(note()).toContain("reads it");
    await type(title, "");
    const words = document.querySelector<HTMLTextAreaElement>("#new-ticket-note")!;
    const before = words.value;
    await type(words, `Fix this\n${before}`);
    expect(note()).toBe("@claude looks at the picture, names the ticket and does what you wrote.");
    await type(words, before);
    expect(note()).toEndWith("suggests what to do.");
    await click(button(start === "later" ? /^Save for later/ : start === "waits" ? /^Wait for @claude/ : /^Look with @claude/));
    expect(created).toEqual([{
      title: "", body: `![image](${url})`, mode: "interview", fromPicture: true,
      status: start === "now" ? "planning" : start === "later" ? "backlog" : "ready",
    }]);
  });
}

/** Team's Defaults, on all boards ("") or one. */
async function teamDefaults(scope: string) {
  const { TeamDefaults } = await import("../settings/BoardSettingsDialog");
  const { useState } = await import("react");
  return createElement(function Defaults() {
    const [now, onScope] = useState(scope);
    return createElement(TeamDefaults, { slug: "demo", scope: now, onScope, reload() {}, onDirty() {} });
  });
}

test("Team on this board saves the default for this board only, with Save", async () => {
  providers("claude", "codex");
  answers["GET /api/plan"] = { plans: { claude: {} } };
  const path = "/api/profiles/demo/teammates";
  const teammates = [mate("claude", "claude", { isDefault: true }), mate("codex", "codex")];
  answers[`GET ${path}`] = { default: "claude", teammates };
  answers[`POST ${path}/default`] = { default: "codex", teammates };
  answers["GET /api/profiles/demo?teamDefaults=1"] = { board: demo, shared: {}, small: null };
  answers["GET /api/profiles"] = [demo];
  await render(await teamDefaults("demo"));
  await click(button("Default teammate"));
  await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent?.includes("@codex"))!);
  expect(sent).toEqual([]);
  expect(document.querySelectorAll(".bset-yai .badge.plan").length).toBe(0);
  await click(button("Save"));
  expect(sent).toEqual([{ method: "POST", path: path + "/default", body: { name: "codex", scope: "board", expected: { coreRevision: 0, default: "claude", boardOverride: null } } }]);
  expect(button("Default teammate").textContent).toContain("@codex");
  expect(button("Save").disabled).toBe(true);
});

test("New ticket keeps the chosen face visible when picked from All", async () => {
  const claude = mate("fox", "claude", { isDefault: true }), codex = mate("owl", "codex");
  const others = Array.from({ length: 5 }, (_, i) => mate(`m${i}`, "claude", { aiOf: null }));
  const mates = { default: null, needsFirst: false, teammates: [...others, codex, claude] };
  const props = { mates, boardAi: "claude" as const, asks: false, onPick() {}, onAdd() {}, onSetup() {} };
  const slots = () => Array.from(document.querySelectorAll(".dk-pick-n, .dk-pick .sr-only"), (el) => el.textContent);
  for (const picked of [claude, codex, others[4]]) {
    await render(createElement(WhoStarts, { ...props, picked }));
    expect(slots()).toEqual(["@fox", "@owl", "@m0", "@m1", "@m2", picked === others[4] ? "@m4" : "@m3", "All"]);
    expect(document.querySelector(".who-starts [role=status] b")?.textContent).toBe("@" + picked.name);
    unmount?.(); unmount = null;
  }
  await render(createElement(WhoStarts, { ...props, picked: claude, only: (m) => m.runsOn.ai === "claude" }));
  expect(slots()).toEqual(["@fox", "@m0", "@m1", "@m2", "@m3", "@m4"]);
});

async function chooseDefaults() {
  for (const field of ["Model", "Effort"]) {
    await click(button(field + " for this ticket"));
    const first = document.querySelector<HTMLElement>('[role="option"]')!;
    expect(first.textContent).toMatch(/default/i);
    await click(first);
  }
}

for (const explicit of [false, true]) {
  test(`New ticket shows full values and saves ${explicit ? "explicit picks" : "inherited defaults"}`, async () => {
    const { NewTicketDialog } = await import("../board/NewTicketDialog");
    answers["GET /api/profiles/demo/commands"] = [];
    answers["GET /api/snippets?profile=demo"] = [];
    const model = "gpt-6.3-astra";
    setProviders([{ id: "codex", name: "Codex", capabilities: {}, models: [
      { id: model, label: model, default: true, efforts: ["medium", "high"], defaultEffort: "medium" },
    ] }] as never);
    const first = mate("longteammatename", "codex", { isDefault: true });
    const mates = { default: first.name, needsFirst: false, teammates: [first, mate("claude", "claude")] };
    const saved: { model?: string; effort?: string }[] = [];
    await render(createElement(NewTicketDialog, {
      slug: "demo", mates, profile: { effort: "high" }, onClose() {}, onAddMate() {}, onSetup() {},
      async onCreate(input) { saved.push(input); },
    }));
    await type(document.querySelector<HTMLInputElement>("#new-ticket-title")!, "Test");
    await click(button("Model and effort"));
    const values = () => [...document.querySelectorAll(".new-ticket-run-panel .select-value")].map(el => el.textContent);
    expect(values()).toEqual(["GPT-6.3 Astra", "Medium"]);
    const chooseSame = async () => {
      for (const field of ["Model", "Effort"]) {
        await click(button(field + " for this ticket"));
        const options = document.querySelectorAll<HTMLElement>('[role="option"]');
        expect(options[0].textContent).toMatch(/default/i);
        await click(options[1]);
      }
    };
    await chooseSame();
    await click(button(/@claude$/));
    expect(values()[1]).toBe("High");
    await click(button(/@longteammatename$/));
    expect(values()).toEqual(["GPT-6.3 Astra", "Medium"]);
    await chooseSame();
    if (!explicit) await chooseDefaults();
    expect(values()).toEqual(["GPT-6.3 Astra", "Medium"]);
    await click(button(/^Save for later/));
    expect(saved[0].model).toBe(explicit ? model : undefined);
    expect(saved[0].effort).toBe(explicit ? "medium" : undefined);
  });
}

// "old main model": a board saved before main tickets lost their own model; the saved value counts for nothing.
for (const scenario of ["untouched", "reset", "override", "old main model", "default AI", "named default"] as const) {
  test(`New ticket keeps the displayed Claude teammate and settings: ${scenario}`, async () => {
    const { NewTicketDialog } = await import("../board/NewTicketDialog");
    answers["GET /api/profiles/demo/commands"] = [];
    answers["GET /api/snippets?profile=demo"] = [];
    providers("claude");
    const ink = mate("ink", "claude", { aiOf: null, isDefault: scenario === "named default" });
    ink.runsOn = { ...ink.runsOn, model: "opus", effort: "high" };
    const own = mate("fox", "claude", { isDefault: scenario === "default AI" });
    const teammates = own.isDefault || ink.isDefault ? [ink, own] : [ink];
    const mates = { default: teammates.find(m => m.isDefault)?.name ?? null, needsFirst: false, teammates };
    const saved: { teammate?: string; model?: string; effort?: string }[] = [];
    await render(createElement(NewTicketDialog, {
      slug: "demo", mates, profile: scenario === "old main model" || mates.default ? { mainModel: "haiku" } as never : {},
      onClose() {}, onAddMate() {}, onSetup() {}, async onCreate(input) { saved.push(input); },
    }));
    await type(document.querySelector<HTMLInputElement>("#new-ticket-title")!, "Test");
    await click(button("Model and effort"));
    expect(document.querySelector(".who-starts [role=status] b")?.textContent).toBe(own.isDefault ? "@fox" : "@ink");
    const values = () => [...document.querySelectorAll(".new-ticket-run-panel .select-value")].map(el => el.textContent);
    if (scenario === "reset" || scenario === "override") {
      for (const [field, label] of [["Model", "Sonnet"], ["Effort", "Low"]]) {
        await click(button(field + " for this ticket"));
        await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent?.startsWith(label))!);
      }
      if (scenario === "reset") await chooseDefaults();
    }
    const explicit = scenario === "override";
    expect(values()[0]).toMatch(explicit ? /^Sonnet/ : own.isDefault ? /^Default/ : /^Opus/);
    expect(values()[1]).toBe(explicit ? "Low" : own.isDefault ? "Default" : "High");
    await click(button(/^Save for later/));
    expect(saved[0].teammate).toBe(mates.default ? undefined : "ink");
    expect(saved[0].model).toBe(explicit ? "sonnet" : undefined);
    expect(saved[0].effort).toBe(explicit ? "low" : undefined);
  });
}

const demo = { slug: "demo", name: "Demo", path: "/demo" };
const defaultsPath = "/api/profiles/demo/teammates";
const defaultsPost = `POST ${defaultsPath}/default`;
const defaultsGet = `GET ${defaultsPath}`;
function choices(coreAgent: string | null, boardOverride: string | null = null) {
  const start = boardOverride ?? coreAgent ?? "codex";
  return {
    coreAgent, coreRevision: coreAgent ? 1 : 0, boardOverride, default: start,
    teammates: ["claude", "codex"].map(name => ({ ...mate(name, name, { isDefault: name === start }), shared: true })),
  };
}
async function settings(shared = false, core: string | null = null) {
  providers("claude", "codex");
  answers["GET /api/plan"] = { plans: { claude: {} } };
  answers[defaultsGet] = choices(core);
  answers["GET /api/profiles"] = [demo];
  answers["GET /api/profiles/demo?teamDefaults=1"] = { board: demo, shared: {}, small: null };
  await render(await teamDefaults(shared ? "" : "demo"));
}
async function choose(field: string, value: string) {
  await click(button(field));
  await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el => el.textContent?.includes(value))!);
}
/** Who does tasks: tap the task's line, pick who in its sheet, then Done. */
async function pickWho(task: string, who: string) {
  // Closed in one row while every kind follows the ticket.
  const fold = document.querySelector<HTMLElement>('.bset-tw-fold[aria-expanded="false"]');
  if (fold) await click(fold as HTMLButtonElement);
  await click(button(new RegExp(`^${task}:`)));
  await click([...document.querySelectorAll<HTMLElement>('[role="radio"]')].find(el => el.textContent?.startsWith(who))!);
  await click(button("Done"));
}
const legacy = { coreRevision: 0, default: "codex", boardOverride: null };
const inherited = { coreRevision: 1, default: "claude", boardOverride: null };
const overridden = { coreRevision: 1, default: "codex", boardOverride: "codex" };

test("Team saves the shared starter without setting a board exception", async () => {
  await settings(true);
  await choose("Default teammate", "@claude");
  answers[defaultsPost] = choices("claude");
  await click(button("Save"));
  expect(sent).toEqual([{ method: "POST", path: defaultsPath + "/default",
    body: { name: "claude", scope: "core", expected: legacy } }]);
  expect(button("Default teammate").textContent).toContain("@claude");
  expect(button("Save").disabled).toBe(true);
});

test("Team on this board overrides the starter and can return to the all-boards default", async () => {
  await settings(false, "claude");
  expect(button("Default teammate").textContent).toContain("Same as all boards");
  await choose("Default teammate", "@codex");
  answers[defaultsPost] = choices("claude", "codex");
  await click(button("Save"));
  expect(sent[0].body).toEqual({ name: "codex", scope: "board", expected: inherited });
  expect(button("Default teammate").textContent).toContain("@codex");
  await choose("Default teammate", "Same as all boards");
  answers[defaultsPost] = choices("claude");
  await click(button("Save"));
  expect(sent[1].body).toEqual({ name: "", scope: "inherit", expected: overridden });
  expect(button("Default teammate").textContent).toContain("Same as all boards");
  expect(button("Save").disabled).toBe(true);
});

test("Team refreshes the revision on conflict and retains the draft for explicit retry", async () => {
  await settings();
  await choose("Default teammate", "@claude");
  answers[defaultsGet] = choices("claude", "codex");
  answers[defaultsPost] = Response.json({ error: "Someone changed the defaults." }, { status: 409 });
  await click(button("Save"));
  expect(sent[0].body).toEqual({ name: "claude", scope: "board", expected: legacy });
  expect(document.body.textContent).toContain("Someone changed the defaults.");
  expect(button("Default teammate").textContent).toContain("@claude");
  expect(button("Save").disabled).toBe(false);
  answers[defaultsPost] = choices("claude", "claude");
  await click(button("Save"));
  expect(sent[1].body).toEqual({ name: "claude", scope: "board", expected: overridden });
  expect(button("Save").disabled).toBe(true);
});

test("Team Make default and Use core agent refresh the selected teammate after each save", async () => {
  const { TeamPage } = await import("../team/Team");
  providers("claude", "codex");
  answers[defaultsGet] = choices("claude");
  answers["GET /api/profiles/demo/teammate-gallery"] = gallery("claude", ["claude", "codex"]);
  answers["GET /api/profiles/demo/memory"] = { rules: [], facts: [], claude: [] };
  answers["GET /api/team-usage"] = { teammates: {}, templates: {} };
  for (const name of ["claude", "codex"]) answers[`${defaultsGet}/${name}/now`] = { places: [] };
  await render(createElement(TeamPage, { slug: "demo", boardName: "Demo", onStartHuddle() {}, onOpenMemory() {} }));
  await click(button(/codex/i));
  answers[defaultsPost] = answers[defaultsGet] = choices("claude", "codex");
  await click(button("Make default"));
  expect(sent).toEqual([{ method: "POST", path: defaultsPath + "/default", body: { name: "codex", scope: "board", expected: inherited } }]);
  expect(document.querySelector(".tp-title")?.textContent).toContain("Default");
  answers[defaultsPost] = answers[defaultsGet] = choices("claude");
  await click(button("Use core agent"));
  expect(sent[1].body).toEqual({ name: "codex", scope: "inherit", expected: overridden });
  expect(button("Use core agent")).toBeUndefined();
  expect(button("Make default")).toBeTruthy();
  answers[defaultsPost] = Response.json({ error: "Defaults changed." }, { status: 409 });
  answers[defaultsGet] = choices("claude", "codex");
  await click(button("Make default"));
  expect(sent[2].body).toEqual({ name: "codex", scope: "board", expected: inherited });
  expect(button("Use core agent")).toBeTruthy();
  expect(button("Make default")).toBeUndefined();
});

test("Team reports saved groups and retries only the failed starter", async () => {
  await settings(true);
  await click(document.querySelector<HTMLElement>('[data-ai="claude"] .bset-yai-head')!);
  await choose("Claude effort", "high");
  await choose("Small jobs", "@claude");
  await choose("Default teammate", "@claude");
  answers[defaultsPost] = Response.json({ error: "Try again." }, { status: 500 });
  await click(button("Save"));
  expect(document.body.textContent).toContain("Models and tasks saved. Small jobs saved. Default teammate could not be saved. Try again.");
  expect(button("Save").disabled).toBe(false);
  expect(sent[0].body.teamDefaults.effort).toBe("high");
  expect(sent[1].body).toEqual({ smallJob: "claude", teamDefaults: {} });
  answers[defaultsPost] = choices("claude");
  await click(button("Save"));
  expect(sent).toHaveLength(4);
  expect(sent[3]).toEqual(sent[2]);
  expect(button("Save").disabled).toBe(true);
});

test("saved bots on one Agent use distinct IDs and a missing default requires an explicit pick", async () => {
  const { NewTicketDialog } = await import("../board/NewTicketDialog");
  providers("codex");
  const pip = "a".repeat(32), jay = "b".repeat(32);
  const teammates = [mate(pip, "codex", { botId: pip, handle: "pip" }), mate(jay, "codex", { botId: jay, handle: "jay" })];
  const created: string[] = [];
  await render(createElement(NewTicketDialog, {
    slug: "demo", mates: { default: null, defaultProblem: "Pick a bot", teammates }, onClose() {}, onAddMate() {}, onSetup() {},
    async onCreate(input) { created.push(input.teammate!); },
  }));
  await type(document.querySelector<HTMLInputElement>("#new-ticket-title")!, "Proof");
  expect(button(/^Save for later/).disabled).toBe(true);
  expect(words()).toContain("Pick a bot");
  expect(words()).not.toContain(pip);
  await click(button(/@jay$/));
  await click(button(/^Save for later/));
  expect(created).toEqual([jay]);
});

test("pending Team save guards scope, preserves rejection and retries only the starter", async () => {
  await settings(true);
  await pickWho("Design", "@claude");
  await choose("Default teammate", "@claude");
  let finish!: (answer: Response) => void;
  answers[defaultsPost] = new Promise(resolve => { finish = resolve; });
  await click(button("Save"));
  expect(sent).toHaveLength(2);
  await choose("Settings for", "This board");
  expect(button("Settings for").textContent).toContain("All boards");
  await click(button(/Cancel|Keep editing|Stay/));
  await act(async () => finish(unavailable()));
  await settle();
  expect(words()).toContain("Models and tasks saved. Default teammate could not be saved. Unavailable");
  expect(button("Default teammate").textContent).toContain("@claude");
  expect(sent[0].body.teamDefaults.expectedTaskModels).toBeNull();
  answers[defaultsPost] = choices("claude");
  await click(button("Save"));
  expect(sent.map(r => r.method)).toEqual(["PATCH", "POST", "POST"]);
});

test("pending board save keeps fields inert until delayed success", async () => {
  await settings(false, "claude");
  await choose("Default teammate", "@codex");
  let finish!: (answer: unknown) => void;
  answers[defaultsPost] = new Promise(resolve => { finish = resolve; });
  await click(button("Save"));
  expect(button("Default teammate").closest("[inert]")).toBeTruthy();
  await act(async () => finish(choices("claude", "codex")));
  await settle();
  expect(button("Default teammate").closest("[inert]")).toBeNull();
  expect(button("Default teammate").textContent).toContain("@codex");
  expect(button("Save").disabled).toBe(true);
});

test("board uses merged rows for retry after partial save", async () => {
  await settings(false, "claude");
  await pickWho("Design", "@claude");
  await choose("Default teammate", "@codex");
  const row = { provider: "claude", teammate: "claude", model: "", effort: "" };
  const taskModels = { design: row, build: row };
  answers["PATCH /api/profiles/demo"] = { ...demo, taskModels };
  answers[defaultsPost] = unavailable();
  await click(button("Save"));
  expect(sent[0].body).toEqual({ taskModels: { design: row }, expectedTaskModels: null });
  expect(words()).toContain("Models and tasks saved. Default teammate could not be saved.");
  expect(button(/^Build:/).textContent).toContain("@claude");
  await pickWho("Build", "@codex");
  answers[defaultsPost] = choices("claude", "codex");
  await click(button("Save"));
  expect(sent[2].body.expectedTaskModels).toEqual(taskModels);
});
