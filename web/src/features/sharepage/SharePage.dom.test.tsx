// The page of someone a ticket was shared with: every address it calls is on the contract's list (contracts/api.md
// "Sharing a ticket"), it never keeps the link's secret, and it draws a person's words as plain text.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

const SECRET = "Ab_-".repeat(10) + "xyz";
const PAGE = "https://share.example/t/abcdefghi1";
GlobalRegistrator.register({ url: `${PAGE}#${SECRET}` });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const T = "/api/profiles/:slug/tickets/:id";
const H = "/api/profiles/:slug/huddles";
/** Every address the share's own web address answers, as the contract writes it. A new one goes there first. */
const LIST = [
  ...["GET me", "PATCH me", "POST open", "POST join", "POST leave", "POST here", "GET events", "GET tickets", "GET messages", "POST messages", "POST messages/:mid/remind", "POST keys/:uuid", "POST attachments"]
    .map((r) => r.replace(" ", " /api/share/:sid/")),
  `GET ${T}`,
  ...["conversation", "tool/:x", "agent/:x", "workflow/:x/script", "workflow/:x/agent/:y", "simplified", "family-view", "status", "guests", "usage", "diff", "outputs", "outputs/:path*", "file", "live-tab"]
    .map((r) => `GET ${T}/${r}`),
  `POST ${T}/find-files`,
  `GET ${H}`, `GET ${H}/:hid`, `GET ${H}/:hid/participants/:handle/session`, `GET ${H}/:hid/participants/:handle/session/tool/:x`,
  "GET /api/attachments/:name", "GET /api/attachments/:name/info", "GET /api/avatars",
].map((r) => new RegExp(`^${r.replace(/:path\*/, ".+").replace(/:\w+/g, "[^/]+")}$`));
/** The tickets of the share: the one shared and its tasks. */
const OURS = ["t_shop", "t_list", "t_page"];
const listed = (method: string, url: string): boolean => {
  const u = new URL(url, location.href);
  if (u.origin !== location.origin) return false;
  const ticket = /\/tickets\/([^/]+)/.exec(u.pathname)?.[1] ?? u.searchParams.get("ticket");
  if (/\/huddles$/.test(u.pathname) && !u.searchParams.get("ticket")) return false;
  return LIST.some((r) => r.test(`${method} ${u.pathname}`)) && (!ticket || !u.pathname.startsWith("/api/profiles/") || OURS.includes(ticket));
};

let calls: { method: string; url: string; body?: string }[] = [];
const off = () => calls.filter((c) => !listed(c.method, c.url)).map((c) => `${c.method} ${c.url}`);
const paths = () => new Set(calls.map((c) => `${c.method} ${new URL(c.url, location.href).pathname}`));

const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const BOT = "a".repeat(32);
const ticket = (id: string, more = {}) => ({ id, title: `Title of ${id}`, status: "in_progress", mode: "auto", order: 0, outcome: "done", createdAt: at(90), updatedAt: at(5), runCount: 1,
  sessionStarted: true, teammate: BOT, names: { [BOT]: "pip" }, provider: "claude", results: [], ...more });
const msg = (id: string, from: string, name: string, text: string, more = {}) => ({ id, at: at(4), version: 1, from, name, color: 1, text, files: [], to: "ai", state: "waiting", ...more });
const QUESTIONS = [{ question: "Which hours on Sundays?", options: [{ label: "9 to 13" }, { label: "Closed" }], multiSelect: false }];

let me: Record<string, any>;
let answers: Record<string, unknown>;
/** What the board says to a filled-in key box. */
let keysAnswer: () => Response;
function board() {
  me = { state: "none", owner: { name: "Leo", here: true } };
  const seat = { handle: "pip", role: "Tests", preset: "pip", botId: BOT, model: null, mode: "tagged", lead: false, canEdit: false, workspace: "shared", status: "idle", kind: "agent", cursor: 2, joinedAt: at(30), provider: "claude", sessionStarted: true, running: false };
  const huddle = { id: "h_1", hostTicket: "t_shop", status: "live", maxParticipants: 8, findings: [], invited: [], seq: 1, posts: 1, sinceUser: 0, stopReason: null, createdAt: at(30), updatedAt: at(10), template: null, topic: "Is it ready?", brief: null, maxCostUsd: 20, participants: [seat] };
  const conversation = { start: 0, total: 9, title: null, entries: [
    { uuid: "e1", at: at(30), role: "user", kind: "text", text: "Build the shop." },
    { uuid: "e2", at: at(29), role: "assistant", kind: "tool", text: "Read: order/form.tsx", toolUseId: "tool1" },
    { uuid: "e3", at: at(28), role: "assistant", kind: "tool", text: "Edit: order/form.tsx", toolUseId: "tool2" },
    { uuid: "e4", at: at(27), role: "assistant", kind: "text", text: "The form is in `order/form.tsx`. See [the other ticket](/bakery/t_secret)." },
    { uuid: "e5", at: at(26), role: "user", kind: "text", text: "Maya writes: the first words", share: { ids: ["m1"] } },
    { uuid: "e6", at: at(25), role: "assistant", kind: "text", text: "I need the payment key.", keys: { reason: "To take payments", replace: false, keys: [{ envName: "PAY_KEY", label: "Payment key" }] } },
    { uuid: "e7", at: at(3), role: "assistant", kind: "text", text: "One question.", questions: QUESTIONS },
  ] };
  const t = "/api/profiles/bakery/tickets";
  answers = {
    "/api/share/abcdefghi1/tickets": { tickets: [ticket("t_shop", { main: true }), ticket("t_list", { partOf: "t_shop", kind: "build", status: "done" }), ticket("t_page", { partOf: "t_shop", kind: "test", running: { startedAt: at(2) } })], after: null },
    "/api/share/abcdefghi1/messages": { messages: [
      msg("m1", "p1", "Maya", "the first words", { at: at(27), state: "sent" }),
      msg("m2", "p2", "Tom", "<img src=x onerror=alert(1)> ![p](https://evil.example/p.png) [[ticket:t_secret]] **bold** https://bakery.example/a"),
    ], before: null },
    [`${t}/t_shop/family-view`]: OURS.map((id, i) => ({ id, depth: i ? 1 : 0, parent: i ? "t_shop" : null, model: null, effort: null, costUsd: 0, needsYou: false, summary: null, finishedAt: null, report: false })),
    [`${t}/t_shop/status`]: { topId: "t_shop", title: "Shop", feature: true, saved: { next: "the hours" }, facts: { size: 3, counts: { done: 1, working: 1 }, groups: [], loose: { total: 2, counts: { done: 1, working: 1 } }, rounds: [], broken: [], paused: [], needsYou: [], prs: [], changes: null }, sections: [{ key: "next", label: "Next", text: "the hours" }], path: "" },
    "/api/profiles/bakery/huddles": [huddle],
    "/api/profiles/bakery/huddles/h_1": { huddle, messages: [{ seq: 1, at: at(20), from: "pip", to: [], text: "It works on my phone." }] },
    "/api/profiles/bakery/huddles/h_1/participants/pip/session": { handle: "pip", kind: "agent", role: "Tests", model: null, mode: "tagged", status: "idle", live: false, costUsd: 0, snapshot: null, ticketId: null, steps: [{ i: 0, kind: "tool", text: "Read: a.ts", at: at(20), toolUseId: "x1" }], total: 1, hasMore: false },
    "/api/avatars": { [BOT]: { animal: "fox", tile: "cream" } },
  };
  for (const id of OURS) Object.assign(answers, {
    [`${t}/${id}`]: ticket(id), [`${t}/${id}/conversation`]: conversation, [`${t}/${id}/guests`]: { guests: [], turns: [], readOnly: false, readOnlyWhy: null },
    [`${t}/${id}/outputs`]: [{ name: "plan.md", size: 40, updatedAt: at(8) }, { name: "shop.png", size: 400, updatedAt: at(8) }], [`${t}/${id}/simplified`]: {},
    [`${t}/${id}/outputs/plan.md`]: "# Plan",
    [`${t}/${id}/tool/tool1`]: { id: "tool1", name: "Read", input: { file_path: "order/form.tsx" }, output: "x", isError: false },
    [`${t}/${id}/usage`]: { runs: [{ run: 1, kind: "chat", startedAt: at(30), model: null, tokens: 10, costUsd: 0.01, pct5h: null, plans: {} }], totals: { costUsd: 0.01, tokens: 10, pctCurrentWindow: null, pctLifetime: null }, plans: { claude: { fiveHour: null, week: null } }, family: null, teammates: null, sideCostUsd: 0, window: null },
    [`${t}/${id}/diff`]: { base: "main", mergeBase: "x", branch: null, additions: 1, deletions: 0, files: [{ path: "order/slots.ts", status: "M", additions: 1, deletions: 0, binary: false, tooLarge: false, hunks: [{ header: "@@ -1 +1 @@", lines: [{ type: "add", text: "const a = 1;", old: null, new: 1 }] }] }] },
  });
}

/** The page's event stream, answered by the test. */
class Stream {
  static open: Stream[] = [];
  onmessage: ((m: { data: string }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onopen: ((e: unknown) => void) | null = null;
  readyState = 1;
  constructor(url: string) { calls.push({ method: "GET", url }); Stream.open.push(this); setTimeout(() => this.onopen?.({}), 0); }
  close() { this.readyState = 2; Stream.open = Stream.open.filter((s) => s !== this); }
  addEventListener() {}
  removeEventListener() {}
}
const event = (e: object) => act(async () => { for (const s of [...Stream.open]) s.onmessage?.({ data: JSON.stringify(e) }); });

const realFetch = globalThis.fetch;
const G = globalThis as Record<string, any>;
const realStream = G.EventSource, realXhr = G.XMLHttpRequest;
G.EventSource = Stream;
G.XMLHttpRequest = class { open(method: string, url: string) { calls.push({ method, url }); } setRequestHeader() {} send() {} abort() {} addEventListener() {} upload = { addEventListener() {} }; };
Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: (url: string) => { calls.push({ method: "POST", url }); return true; } });
globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = String(input instanceof Request ? input.url : input), method = (init.method ?? "GET").toUpperCase();
  const body = init.body ? String(init.body) : undefined;
  calls.push({ method, url, body });
  const p = new URL(url, location.href).pathname, own = /^\/api\/share\/abcdefghi1\/(.+)$/.exec(p)?.[1];
  if (own === "me") return Response.json(me);
  if (own === "open") return JSON.parse(body!).secret === SECRET ? Response.json({ owner: "Leo" }) : Response.json({ error: "this link has closed" }, { status: 410 });
  if (own === "join") return Response.json(me = { ...me, state: "waiting", me: { id: "p1", name: JSON.parse(body!).name, color: 0 } }, { status: 201 });
  if (own === "here") return new Response(null, { status: 204 });
  if (own === "messages" && method === "POST") { const b = JSON.parse(body!); return Response.json({ message: msg("m9", "p1", "Maya", b.text, { at: at(0), form: b.form ?? null }) }, { status: 201 }); }
  if (own?.startsWith("keys/")) return keysAnswer();
  if (own?.endsWith("/remind")) return Response.json({ message: msg("m9", "p1", "Maya", "x", { version: 2, remindedAt: at(0) }) });
  const got = answers[p];
  return got === undefined ? Response.json({ error: "not found" }, { status: 404 }) : typeof got === "string" ? new Response(got) : Response.json(got);
}) as typeof fetch;

/** This file's own copy of the page's code: the live connection is one per page, and other test files have theirs. */
const fresh = () => { for (const k of Object.keys(require.cache)) if (k.includes("/web/src/")) delete require.cache[k]; };
fresh();
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SharePage } = await import("./SharePage");
await import("./TicketPage");

let stop = () => {};
beforeEach(() => { calls = []; board(); localStorage.clear(); sessionStorage.clear(); history.replaceState(null, "", `/t/abcdefghi1#${SECRET}`); });
afterEach(() => { stop(); stop = () => {}; document.body.innerHTML = ""; });
afterAll(async () => { fresh(); globalThis.fetch = realFetch; G.EventSource = realStream; G.XMLHttpRequest = realXhr; await GlobalRegistrator.unregister(); });

const settle = (ms = 30) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const IN = () => ({ state: "in", me: { id: "p1", name: "Maya", color: 0 }, owner: { name: "Leo", here: true }, ticket: { profile: "bakery", id: "t_shop" } });
async function open(state?: object) {
  if (state) me = { ...me, ...state };
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(SharePage, { sid: "abcdefghi1" })));
  stop = () => act(() => root.unmount());
  await settle(60);
}
const text = () => document.body.textContent ?? "";
const button = (name: RegExp, all = document) => [...all.querySelectorAll<HTMLElement>("button")].find((b) => name.test((b.getAttribute("aria-label") ?? "") + (b.textContent ?? "")));
const press = async (el: HTMLElement | null | undefined) => { if (!el) throw new Error("nothing to press"); await act(async () => el.click()); await settle(); };
const tab = (name: string) => press(document.querySelector<HTMLElement>(`#shp-tab-${name}`));
const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});

test("the list itself says no to anything else", () => {
  const T1 = "/api/profiles/bakery/tickets/t_shop";
  for (const [m, u] of [["GET", "/api/state"], ["GET", "/api/profiles"], ["GET", "/api/events"], ["GET", "/api/providers"], ["GET", "/api/profiles/bakery/tickets"], ["POST", `${T1}/chat`], ["PATCH", T1], ["GET", "/api/profiles/bakery/huddles"],
    ["GET", "/api/profiles/bakery/tickets/t_secret"], ["GET", "https://evil.example/api/avatars"], ["DELETE", "/api/share/abcdefghi1/me"]] as const) expect(listed(m, u), `${m} ${u}`).toBe(false);
  expect(listed("GET", `${T1}/outputs/mockups/a.html`)).toBe(true);
});

test("every tab, task, step and button calls only what the shared address answers", async () => {
  await open(IN());
  expect(text()).toContain("The form is in");
  // The steps between two replies, then one step's own text.
  for (const d of [...document.querySelectorAll<HTMLElement>("#shp-panel button[aria-expanded=false]")]) if (d.isConnected) await press(d);
  for (const d of [...document.querySelectorAll<HTMLDetailsElement>("details.tool-row")]) await act(async () => { d.open = true; d.dispatchEvent(new Event("toggle")); });
  await settle();
  for (const t of ["tasks", "huddle", "changes", "outputs", "usage", "chat"]) {
    await tab(t);
    expect(document.querySelector(`#shp-tab-${t}`)?.getAttribute("aria-selected"), t).toBe("true");
    if (t === "chat") continue;
    // Whatever can be opened there is opened.
    for (let i = 0; i < 12; i++) {
      const b = [...document.querySelectorAll<HTMLElement>("#shp-panel button, #shp-panel summary")][i];
      if (!b || (b as HTMLButtonElement).disabled || b.matches("[data-task]")) continue;
      await press(b);
      if (!document.querySelector(`#shp-tab-${t}`)) break;
    }
  }
  await tab("tasks");
  const tasks = [...document.querySelectorAll<HTMLElement>("[data-task]")].map((b) => b.dataset.task!);
  expect(tasks.sort()).toEqual(["t_list", "t_page"]);
  for (const id of tasks) {
    await press(document.querySelector<HTMLElement>(`[data-task="${id}"]`));
    for (const t of ["changes", "outputs", "usage", "chat"]) if (document.querySelector(`#shp-tab-${t}`)) await tab(t);
    await press(button(/Back to the tasks/));
  }
  await event({ type: "ticket.updated", profile: "bakery", ticket: ticket("t_shop", { main: true, running: { startedAt: at(0) } }) });
  await event({ type: "draft", profile: "bakery", id: "t_shop", text: "Writing now" });
  await settle(60);
  expect(off()).toEqual([]);
  for (const want of ["GET /api/share/abcdefghi1/events", "GET /api/share/abcdefghi1/tickets", "GET /api/profiles/bakery/tickets/t_shop/conversation", "GET /api/profiles/bakery/tickets/t_page/conversation",
    "GET /api/profiles/bakery/tickets/t_shop/tool/tool1", "GET /api/profiles/bakery/tickets/t_shop/diff", "GET /api/profiles/bakery/tickets/t_shop/usage", "GET /api/profiles/bakery/huddles/h_1"]) expect([...paths()]).toContain(want);
  // What the page draws loads from the list too: no picture or frame from elsewhere.
  const loads = [...document.querySelectorAll("img[src], iframe[src]")].map((e) => e.getAttribute("src")!).filter((s) => !/^(data:|blob:|\/assets\/|\/avatars\/)/.test(s));
  expect(loads.filter((s) => !listed("GET", s))).toEqual([]);
});

test("a folder without version history has no Changes tab, as on the owner's side", async () => {
  delete answers["/api/profiles/bakery/tickets/t_shop/diff"];
  await open(IN());
  expect(document.querySelector("#shp-tab-outputs")).not.toBeNull();
  expect(document.querySelector("#shp-tab-changes")).toBeNull();
});

test("none of the owner's buttons shows", async () => {
  await open(IN());
  const seen: string[] = [];
  for (const t of ["chat", "tasks", "huddle", "changes", "outputs", "usage"]) { await tab(t); seen.push(...[...document.querySelectorAll("button")].map((b) => `${b.getAttribute("aria-label") ?? ""} ${b.textContent ?? ""}`.trim())); }
  expect(seen.filter((b) => /mark done|start work|\bstop\b|delete|undo change|open in|terminal|invite|add teammate|close huddle|resolve|reveal|finder/i.test(b))).toEqual([]);
});

test("the way in: name, waiting, in; the secret goes nowhere but the two calls that need it", async () => {
  await open();
  expect(document.title).not.toContain("Title of");
  await type(document.querySelector("input")!, "Maya");
  await press(document.querySelector<HTMLElement>("button[type=submit]"));
  expect(text()).toContain("Leo");
  expect(text()).not.toContain("Title of t_shop");
  await event({ type: "share.me", ...IN() });
  await settle(80);
  expect(text()).toContain("Title of t_shop");
  expect(document.title).toBe("Title of t_shop");
  expect(location.hash).toBe("");
  expect(JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })).not.toContain(SECRET);
  expect(calls.filter((c) => (c.url + (c.body ?? "")).includes(SECRET)).map((c) => c.url)).toEqual(["/api/share/abcdefghi1/open", "/api/share/abcdefghi1/join"]);
  expect(off()).toEqual([]);
});

test("a person's words are plain text with links", async () => {
  await open(IN());
  const tom = [...document.querySelectorAll<HTMLElement>(".person-turn")].find((e) => e.textContent!.includes("onerror"))!;
  expect(tom.querySelector(".person-text")!.textContent).toBe("<img src=x onerror=alert(1)> ![p](https://evil.example/p.png) [[ticket:t_secret]] **bold** https://bakery.example/a");
  expect(tom.querySelectorAll("img, button, strong")).toHaveLength(0);
  expect([...tom.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["https://evil.example/p.png", "https://bakery.example/a"]);
  // A message the conversation holds is drawn once, at its entry.
  expect(text().split("the first words")).toHaveLength(2);
  expect([...document.querySelectorAll("a")].map((a) => a.getAttribute("href") ?? "").filter((h) => h.includes("t_secret"))).toEqual([]);
});

test("a huddle's messages in a row are one box here too, until something stands between them", async () => {
  const c = answers["/api/profiles/bakery/tickets/t_shop/conversation"] as any;
  const from = (uuid: string, min: number, text: string) => ({ uuid, at: at(min), role: "user", kind: "text", text, huddleId: "h_1" });
  c.entries.push(from("h1", 2.9, "[#1] @mila: a"), from("h2", 2.8, "[#2] @otto: b"), { uuid: "r1", at: at(2), role: "assistant", kind: "text", text: "Read both." }, from("h3", 1, "[#3] @mila: c"));
  await open(IN());
  const heads = [...document.querySelectorAll(".huddle-digest > summary")].map((e) => e.textContent!);
  expect(heads.length).toBe(2);
  expect(heads[0]).toContain("2 messages· from @mila, @otto");
  expect(heads[1]).toContain("1 message· from @mila");
});

const VALUE = "sk-typed-by-maya";
const keyField = () => document.querySelector<HTMLInputElement>(".keys-field input");
const asksFor = (more: object, id = "t_shop") => {
  const c = structuredClone(answers[`/api/profiles/bakery/tickets/${id}/conversation`]) as any;
  Object.assign(c.entries[5].keys, more);
  answers[`/api/profiles/bakery/tickets/${id}/conversation`] = c;
};

test("a colleague fills in a key box: the value goes out once and stays nowhere", async () => {
  keysAnswer = () => Response.json({ saved: ["PAY_KEY"] }, { status: 202 });
  await open(IN());
  expect(text()).toContain("Goes straight to Leo's computer and is saved there, for every ticket on this board.");
  expect([keyField()!.type, keyField()!.autocomplete]).toEqual(["password", "off"]);
  expect(button(/Save key/)!.hasAttribute("disabled")).toBe(true);
  await type(keyField()!, VALUE);
  const kept = () => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + location.href;
  expect(kept()).not.toContain(VALUE);
  await press(button(/Save key/));
  expect(text()).toContain("PAY_KEY is saved on Leo's computer. @pip is carrying on.");
  expect(keyField()).toBeNull();
  // The field is gone: the keyboard and a screen reader go on at the line that replaced it.
  expect(document.activeElement!.matches(".keys-box.done")).toBe(true);
  expect(calls.filter((c) => ((c.body ?? "") + c.url).includes(VALUE))).toMatchObject([{ method: "POST", url: "/api/share/abcdefghi1/keys/e6", body: JSON.stringify({ keys: { PAY_KEY: VALUE } }) }]);
  expect(kept() + document.body.innerHTML).not.toContain(VALUE);
  expect(off()).toEqual([]);
});

test("a key the owner has got meanwhile is named, and a failed save keeps what was typed", async () => {
  asksFor({ keys: [{ envName: "PAY_KEY", label: "Payment key" }, { envName: "LOG_KEY", label: "Log key" }, { envName: "PATH", label: "Path" }], refused: ["PATH"] });
  await open(IN());
  expect(document.querySelectorAll(".keys-field")).toHaveLength(2);
  expect(text()).toContain("@pip needs PATH. Leo has to do this.");
  const [pay, log] = [...document.querySelectorAll<HTMLInputElement>(".keys-field input")];
  await type(pay, VALUE);
  await type(log, "log-value");
  keysAnswer = () => Response.json({ error: "too many tries, wait a few minutes" }, { status: 429 });
  await press(button(/Save keys/));
  expect(document.querySelector(".keys-box [role=alert]")!.textContent).toBe("Too many tries, wait a few minutes.");
  expect(pay.value).toBe(VALUE);
  keysAnswer = () => Response.json({ error: "taken", code: "taken", names: ["PAY_KEY"] }, { status: 409 });
  await press(button(/Save keys/));
  expect(text()).toContain("Leo already has a key called PAY_KEY. Only Leo can change it.");
  expect([...document.querySelectorAll<HTMLInputElement>(".keys-field input")].map((i) => i.value)).toEqual(["log-value"]);
});

test("a key the owner has, one that can't be saved here and a task's box are the owner's", async () => {
  asksFor({ taken: ["PAY_KEY"] });
  await open(IN());
  expect(text()).toContain("Leo already has a key called PAY_KEY. Only Leo can change it.");
  expect(document.querySelector(".keys-box")).toBeNull();
  await tab("tasks");
  await press(document.querySelector<HTMLElement>('[data-task="t_page"]'));
  expect(text()).toContain("@pip needs a key or password. Leo has to do this.");
  expect(document.querySelector(".keys-box")).toBeNull();
});

test("a box somebody answered or the owner emptied says so", async () => {
  answers["/api/share/abcdefghi1/tickets"] = { tickets: [ticket("t_shop", { main: true, keyCards: { e6: { saved: ["PAY_KEY"], at: at(1), by: { id: "p2", name: "Tom" } } } })], after: null };
  await open(IN());
  expect(text()).toContain("PAY_KEY is saved on Leo's computer.");
  await event({ type: "ticket.updated", profile: "bakery", ticket: ticket("t_shop", { main: true, updatedAt: at(0), keyCards: { e6: { saved: ["PAY_KEY"], at: at(1), removed: at(0) } } }) });
  await settle();
  expect(text()).toContain("Leo has removed it");
  await event({ type: "ticket.updated", profile: "bakery", ticket: ticket("t_shop", { main: true, updatedAt: at(-1), keyCards: { e6: { saved: ["PAY_KEY"], at: at(1), removed: at(0), kept: ["PAY_KEY"] } } }) });
  await settle();
  expect(text()).toContain("Leo has changed it since");
});

test("with the switch on, the page says the messages are checked", async () => {
  await open(IN());
  expect(text()).toContain("Leo passes your messages on to @pip");
  await event({ type: "share.me", ...IN(), me: { ...IN().me, auto: true } });
  expect(text()).toContain("your messages go to @pip after a check");
});

/** Where the page says what it is: "box" above the message box, "chat" first in the conversation. */
const helloAt = () => [...document.querySelectorAll(".shp-hello")].map((e) => (e.closest(".chat-log") ? "chat" : "box"));
const messagesAre = (change: (all: any[]) => any[]) => {
  const k = "/api/share/abcdefghi1/messages", page = structuredClone(answers[k]) as any;
  answers[k] = { ...page, messages: change(page.messages) };
};

test("a newcomer reads what the page is right above the message box, until they write", async () => {
  messagesAre((all) => all.filter((m) => m.from !== "p1"));
  await open(IN());
  expect(helloAt()).toEqual(["box"]);
  expect(document.querySelector(".shp-hello")!.textContent).toContain("Nothing alerts you here: open the link again to see the answer.");
  await type(document.querySelector<HTMLTextAreaElement>(".composer textarea")!, "Is Sunday free?");
  await press(button(/^Send/));
  expect(helloAt()).toEqual(["chat"]);
});

test("closed by a newcomer it goes to the top of the chat and stays there on the next visit; not in a task's chat", async () => {
  messagesAre((all) => all.filter((m) => m.from !== "p1"));
  await open(IN());
  await press(document.querySelector<HTMLElement>(".shp-hello button"));
  expect(helloAt()).toEqual(["chat"]);
  expect(document.querySelector(".shp-hello button")).toBeNull();
  stop();
  document.body.innerHTML = "";
  await open(IN());
  expect(helloAt()).toEqual(["chat"]);
  await tab("tasks");
  await press(document.querySelector<HTMLElement>('[data-task="t_page"]'));
  expect(helloAt()).toEqual([]);
});

test("someone who wrote before finds it at the top of the chat; it waits for their messages first", async () => {
  messagesAre((all) => [...all, msg("m7", "p1", "Maya", "I was here before")]);
  const real = globalThis.fetch;
  let go = () => {};
  const held = new Promise<void>((r) => { go = r; });
  globalThis.fetch = (async (u: string, i?: RequestInit) => { if (String(u).includes("/share/abcdefghi1/messages")) await held; return real(u, i); }) as typeof fetch;
  try {
    await open(IN());
    expect(helloAt()).toEqual([]);
    go();
    await settle(60);
    expect(helloAt()).toEqual(["chat"]);
  } finally { globalThis.fetch = real; }
});

test("closing a file opened from the chat returns to the chat; one opened in Outputs returns to the list", async () => {
  const at0 = () => document.querySelector("[role=tab][aria-selected=true]")!.id;
  const k = "/api/profiles/bakery/tickets/t_shop/conversation", c = structuredClone(answers[k]) as any;
  c.entries[3].mockups = ["plan.md"];
  answers[k] = c;
  await open(IN());
  await press(document.querySelector<HTMLElement>(".chat-mockup"));
  expect(at0()).toBe("shp-tab-outputs");
  await press(button(/Back to the chat/));
  expect(at0()).toBe("shp-tab-chat");
  await press(document.querySelector<HTMLElement>(".chat-mockup"));
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await settle();
  expect(at0()).toBe("shp-tab-chat");
  // Another file picked in the list was opened there.
  await press(document.querySelector<HTMLElement>(".chat-mockup"));
  await press(document.querySelector<HTMLElement>(".output-file"));
  expect(button(/Back to the chat/)).toBeUndefined();
  await tab("chat");
  await tab("outputs");
  expect(button(/Back to the chat/)).toBeUndefined();
});

// Last of these: the page remembers it until it loads again.
test("Leave it to the owner closes the box on this page and calls nothing", async () => {
  await open(IN());
  await type(keyField()!, VALUE);
  await press(button(/Leave it to Leo/));
  expect(text()).toContain("@pip needs a key or password. Leo has to do this.");
  expect(calls.some((c) => c.url.includes("/keys/"))).toBe(false);
});

test("a question form is answered as a message that waits for the owner", async () => {
  await open(IN());
  const form = document.querySelector<HTMLElement>(".qcard")!;
  expect(form.querySelector(".qopt.on")!.textContent).toContain("9 to 13");
  await press(form.querySelector<HTMLElement>(".qmain"));
  const said = calls.filter((c) => c.method === "POST" && c.url.endsWith("/messages"));
  expect(said).toHaveLength(1);
  expect(JSON.parse(said[0].body!)).toMatchObject({ form: "e7" });
  expect(said[0].body).toContain("9 to 13");
  expect(off()).toEqual([]);
});

test("when the share ends, the ticket is gone, the reason shows and nothing calls again", async () => {
  await open(IN());
  await event({ type: "share.ended", why: "done" });
  await settle();
  expect(text()).toContain("This ticket is finished");
  expect(text()).not.toContain("Title of t_shop");
  expect(document.title).toBe("ckanban");
  const n = calls.length;
  await settle(100);
  expect(calls.length).toBe(n);
  expect(Stream.open).toHaveLength(0);
});
