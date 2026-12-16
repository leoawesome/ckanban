// The teammate editor's Learned row and list, and the gallery's "Learned N" tag (happy-dom). The count is what a helper
// is told (the first 30 lines of each file, both scopes); lines past that are listed as not sent; remove and add save.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
// The board's live events (the Claude accounts list subscribes to them): a quiet stream.
(globalThis as { EventSource?: unknown }).EventSource ??= class { onmessage = null; onerror = null; onopen = null; addEventListener() {} close() {} };
globalThis.fetch = (async () => new Response("{}", { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useState } = await import("react");
const { undoLatest } = await import("../../components/toast");
const { LearnedRow } = await import("./LearnedSheet");
const { TeamGallery } = await import("./TeamGallery");

let unmount: (() => void) | null = null;
afterEach(() => { unmount?.(); unmount = null; document.body.innerHTML = ""; });
const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
async function render(el: ReturnType<typeof createElement>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(el); });
  await settle();
  unmount = () => act(() => root.unmount());
}
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim().startsWith(label));
const click = async (b: Element | undefined) => { expect(b).toBeTruthy(); await act(async () => { (b as HTMLElement).click(); }); await settle(); };

const note = (text: string, by = "you", huddle: string | null = null) => ({ text, by, date: "2026-11-18", huddle });

test("the row counts what it is told, the list shows every line and removes and adds", async () => {
  const general = [note("from a huddle", "blast-radius", "h_1"), ...Array.from({ length: 30 }, (_, i) => note(`line ${i}`))];
  const repo = [note("board line")];
  const saved: [string, string[]][] = [];
  const opened: string[] = [];
  await render(createElement(LearnedRow, {
    name: "blast-radius", notes: { general, repo }, cap: 30, defaultScope: "general",
    onSave: async (scope, list) => { saved.push([scope, list.map((n) => n.text)]); return true; },
    onReload: async () => ({ general, repo }),
    ticketOf: (id) => (id === "h_1" ? "t_1" : null), onOpenHuddle: (t, h) => { opened.push(`${t}/${h}`); },
  }));
  const row = button("Learned");
  expect(row?.textContent).toContain("31 things");
  await click(row);
  expect(document.querySelector("[role=dialog]")?.getAttribute("aria-labelledby")).toBeTruthy();
  expect(document.body.textContent).toContain("@blast-radius learned 31 things");
  expect(document.querySelectorAll(".ln-line").length).toBe(32);
  expect(document.querySelectorAll(".ln-line.unsent").length).toBe(1);
  expect(document.body.textContent).toContain("From a huddle · 18 Nov");
  expect(document.body.textContent).toContain("You wrote this");

  await click(button("Remove: board line"));
  expect(saved.at(-1)).toEqual(["repo", []]);

  const input = document.querySelector<HTMLInputElement>(".ln-add input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Check the phone width");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(button("Add"));
  expect(saved.at(-1)?.[0]).toBe("general");
  expect(saved.at(-1)?.[1].slice(0, 2)).toEqual(["Check the phone width", "from a huddle"]);

  await click(button("open huddle"));
  expect(opened).toEqual(["t_1/h_1"]);
});

type Notes = { general: ReturnType<typeof note>[]; repo: ReturnType<typeof note>[] };
/** The server's copy of a teammate's notes (a huddle can write to it while the list is open) and the Team tab's copy,
 *  which reloads from it and saves to it the way Team.tsx does. */
function board(start: Notes) {
  const server: Notes = { general: [...start.general], repo: [...start.repo] };
  const saves: string[][] = [];
  function Harness() {
    const [notes, setNotes] = useState<Notes>({ general: [...start.general], repo: [...start.repo] });
    return createElement(LearnedRow, {
      name: "reviewer", notes, cap: 30, defaultScope: "general", ticketOf: () => null,
      onReload: async () => { const n = { general: [...server.general], repo: [...server.repo] }; setNotes(n); return n; },
      onSave: async (scope, list) => { server[scope] = [...list]; saves.push(list.map((n) => n.text)); setNotes((n) => ({ ...n, [scope]: [...list] })); return true; },
    });
  }
  return { server, saves, el: createElement(Harness) };
}
const texts = (l: { text: string }[]) => l.map((n) => n.text);
const typeAndAdd = async (t: string) => {
  const input = document.querySelector<HTMLInputElement>(".ln-add input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, t);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(button("Add"));
};

test("Undo puts back only the removed line, at its place, and keeps a line added since", async () => {
  const b = board({ general: [note("a"), note("b"), note("c")], repo: [] });
  await render(b.el);
  await click(button("Learned"));
  await click(button("Remove: b"));
  expect(texts(b.server.general)).toEqual(["a", "c"]);
  await typeAndAdd("new");
  expect(texts(b.server.general)).toEqual(["new", "a", "c"]);
  await act(async () => { expect(undoLatest()).toBe(true); });
  await settle();
  expect(texts(b.server.general)).toEqual(["new", "a", "b", "c"]);
});

test("a huddle's lesson saved while the list is open is kept by remove, add and Undo", async () => {
  const b = board({ general: [note("a"), note("b")], repo: [] });
  await render(b.el);
  // Saved before the list opens: opening shows it.
  b.server.general.unshift(note("lesson 1", "reviewer", "h_1"));
  await click(button("Learned"));
  expect(document.body.textContent).toContain("lesson 1");
  // Saved while it is open: each save starts from the latest notes.
  b.server.general.unshift(note("lesson 2", "reviewer", "h_2"));
  await click(button("Remove: a"));
  expect(texts(b.server.general)).toEqual(["lesson 2", "lesson 1", "b"]);
  b.server.general.unshift(note("lesson 3", "reviewer", "h_3"));
  await typeAndAdd("mine");
  expect(texts(b.server.general)).toEqual(["mine", "lesson 3", "lesson 2", "lesson 1", "b"]);
  b.server.general.unshift(note("lesson 4", "reviewer", "h_4"));
  await act(async () => { expect(undoLatest()).toBe(true); });
  await settle();
  expect(texts(b.server.general)).toEqual(["lesson 4", "mine", "lesson 3", "lesson 2", "lesson 1", "a", "b"]);
});

test("a line added just after midnight gets the local date", async () => {
  const tz = process.env.TZ;
  process.env.TZ = "Pacific/Kiritimati"; // UTC+14: 00:30 on 16 Dec here is still 15 Dec in UTC
  setSystemTime(new Date("2026-12-16T00:30:00+14:00"));
  try {
    const b = board({ general: [], repo: [] });
    await render(b.el);
    await click(button("Learned"));
    await typeAndAdd("late night");
    expect(b.server.general[0]?.date).toBe("2026-12-16");
  } finally {
    setSystemTime();
    process.env.TZ = tz;
  }
});

test("nothing learned reads Nothing yet", async () => {
  await render(createElement(LearnedRow, { name: "qa", notes: { general: [], repo: [] }, cap: 30, defaultScope: "repo", onSave: async () => true, onReload: async () => null, ticketOf: () => null }));
  expect(button("Learned")?.textContent).toContain("Nothing yet");
});

test("the gallery tags owned rows with Learned N, none at 0", async () => {
  const entry = (name: string, have: boolean) => ({
    name, prompt: "p", about: name, avatar: null, mode: "tagged", workspace: "shared", lead: false, canEdit: false,
    provider: "claude", model: null, effort: null, standIn: null, have: have ? { name, scope: "global" } : null,
  });
  const gallery = { default: { provider: "claude", model: null, effort: null, reason: "because Claude is signed in" }, ais: [], entries: [entry("reviewer", true), entry("qa", true), entry("security", false)] };
  const notes = { cap: 30, notes: { reviewer: { general: [note("a"), note("b")], repo: [note("c")] }, qa: { general: [], repo: [] }, _all: { general: [note("x")], repo: [] } } };
  await render(createElement(TeamGallery, {
    slug: "kanban", boardName: "Kanban", gallery: gallery as never, presets: [], notes, onClose: () => {}, onOpen: () => {}, onAdded: () => {}, onScratch: () => {}, onError: () => {},
  }));
  const tags = [...document.querySelectorAll(".gal-tag.learned")].map((t) => t.textContent);
  expect(tags).toEqual(["Learned 3"]);
  expect(document.querySelectorAll(".gal-tag").length).toBe(3);
});
