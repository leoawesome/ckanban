import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import { settled } from "../../lib/pageWait";

GlobalRegistrator.register({ width: 390, height: 844 });
afterAll(() => GlobalRegistrator.unregister());
const { MemoryPage, useBoardRead } = await import("./MemoryPage");
const { Toaster, undoLatest } = await import("../../components/toast");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");

const settle = () => settled(20);
type Answer = (url: string, method: string, body: any) => unknown;
const USER = { kind: "user", by: "you", ticket: null, huddle: null };
const rule = (id: string, text: string, over = {}) => ({ id, kind: "rule", text, scope: "board", source: USER, date: "2026-12-17", withUser: false, ...over });
const fact = (id: string, topic: string, title: string, over = {}) => ({ id, kind: "fact", topic, title, text: `${title}. The whole of it.`, scope: "board", source: USER, date: null, opened: 0, ...over });
const view = (over = {}) => ({ rules: [], facts: [], claude: [], cap: 30, ruleMax: 200, factMax: 4000, titleMax: 120, topicMax: 40, ...over });
const learned = (over = {}) => ({ newCount: 0, changes: [], cleanedAt: null, cleaning: false, cleanError: null, cleaner: "claude", ...over });

/** The page over a stand-in server; what it was asked to change is in `writes`. */
async function page(answer: Answer, props: Partial<Parameters<typeof MemoryPage>[0]> = {}) {
  const originals = [globalThis.fetch, globalThis.EventSource] as const;
  const writes: [string, string, unknown?][] = [];
  globalThis.EventSource = class extends EventTarget { close() {} } as unknown as typeof EventSource;
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const url = path.replace("/api/profiles/sample/", ""), method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (method !== "GET") writes.push(body ? [method, url, body] : [method, url]);
    const v = answer(url, method, body);
    return v instanceof Response ? v : Response.json(v ?? {});
  }) as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  flushSync(() => root.render(<><MemoryPage slug="sample" {...props} /><Toaster /></>));
  await settle();
  const button = (name: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes(name))!;
  return {
    host, writes, button,
    titles: () => [...host.querySelectorAll(".mem-line .mem-t")].map((l) => l.textContent),
    click: async (name: string, within?: ParentNode) => { button(name, within).click(); await settle(); },
    dialog: () => document.querySelector<HTMLElement>("[role=dialog]")!,
    type: async (selector: string, value: string) => {
      const el = document.querySelector<HTMLTextAreaElement>(selector)!;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
    },
    close: () => {
      root.unmount();
      host.remove();
      [globalThis.fetch, globalThis.EventSource] = originals;
    },
  };
}

test("rules by board, facts by topic, and a search opens what it finds", async () => {
  const opened: string[] = [];
  const memory = view({
    rules: [...[1, 2, 3, 4, 5].map((n) => rule(`r${n}`, `Rule ${n}`)), rule("r6", "Everywhere", { scope: "all", source: { ...USER, kind: "ticket", by: "board", ticket: "t_old" } })],
    facts: [fact("f_1", "Prices", "Stone tops", { opened: 6, source: { ...USER, kind: "meeting" }, date: "2026-12-16" }), fact("f_2", "Shop", "Hours", { scope: "all" }), fact("f_3", "prices", "Delivery")],
  });
  const p = await page((url) => (url === "memory" ? memory : learned()), { onOpenTicket: (id) => opened.push(id) });
  try {
    expect([...p.host.querySelectorAll(".mem-h")].map((h) => h.textContent)).toEqual(["Rules 6", "Facts 3"]);
    // A phone shows the first five; the topics are closed.
    expect(p.titles()).toEqual(["Rule 1", "Rule 2", "Rule 3", "Rule 4", "Rule 5"]);
    await p.click("Show all 6");
    expect([...p.host.querySelectorAll(".mem-pin")].map((h) => h.textContent)).toEqual(["This board", "All boards"]);
    expect(p.button("Everywhere").textContent).toBe("EverywhereYour correction, 17 Dec");
    await p.click("Everywhere");
    await p.click("Open the ticket");
    expect(opened).toEqual(["t_old"]);
    await p.click("Prices 2");
    expect(p.button("Stone tops").textContent).toBe("Stone topsFrom a meeting, 16 Dec, opened 6 times");
    await p.click("Stone tops");
    expect(p.host.textContent).toContain("Stone tops. The whole of it.");
    await p.type(".mem-tools input", "hours");
    expect(p.titles()).toEqual(["Hours"]);
    expect(p.button("Hours").textContent).toBe("HoursYou wrote it, all boards, not opened yet");
    expect(p.host.textContent).toContain("Nothing found.");
    expect(p.button("Clean-up and changes")).toBeUndefined();
  } finally { p.close(); }
});

test("Claude's own memory is there to read, and only when there is some", async () => {
  // `opened` counts only the board's own tool: Claude reads these files itself, so the row says nothing about it.
  const own = { id: "c_1", kind: "claude", title: "Kitchen rates", about: "Per foot", opened: 0 };
  let some = true;
  const p = await page((url) => (url === "memory" ? view({ claude: some ? [own] : [] }) : url === "memory/c_1" ? { ...own, text: "RM330." } : learned()));
  try {
    await p.click("From Claude’s own memory 1");
    expect(p.host.textContent).not.toContain("RM330.");
    expect(p.button("Kitchen rates").textContent).toBe("Kitchen rates");
    await p.click("Kitchen rates");
    expect(p.host.querySelector(".mem-text")!.textContent).toBe("RM330.");
    expect(p.button("Forget")).toBeUndefined();
    expect(p.button("Edit")).toBeUndefined();
  } finally { p.close(); }
  some = false;
  const q = await page((url) => (url === "memory" ? view() : learned()));
  try { expect(q.host.textContent).not.toContain("Claude’s own memory"); } finally { q.close(); }
});

test("a line is added, edited and forgotten, each with Undo", async () => {
  let rules = [rule("r1", "First")];
  const p = await page((url, method, body) => {
    if (url === "memory" && method === "POST") { rules = [rule("r2", body.text), ...rules]; return { ...rules[0], changeId: "c_add", moved: ["An old one"] }; }
    if (method === "PUT") { rules = rules.map((r) => (r.id === "r2" ? { ...r, ...body } : r)); return { ...rules[0], changeId: "c_edit", moved: [] }; }
    if (method === "DELETE") { const gone = rules[0]; rules = rules.slice(1); return { ...gone, changeId: "c_gone" }; }
    return url === "memory" ? view({ rules }) : learned();
  });
  try {
    await p.click("Add");
    expect(p.dialog().textContent).toContain("What should every teammate know?");
    await p.type("#mem-text", "x".repeat(201));
    expect(p.dialog().textContent).toContain("201 of 200 characters. Say it shorter, or save it as a fact.");
    const add = () => [...p.dialog().querySelectorAll<HTMLButtonElement>(".tp-foot button")][0];
    expect(add().disabled).toBe(true);
    await p.type("#mem-text", "Second");
    add().click();
    await settle();
    expect(p.titles()).toEqual(["Second", "First"]);
    expect(document.body.textContent).toContain("Added. To make room, “An old one” is a fact now.");
    await p.click("Second");
    await p.click("Edit");
    await p.type("#mem-text", "Third");
    await p.click("Save");
    expect(p.titles()).toEqual(["Third", "First"]);
    await p.click("Forget");
    expect(p.titles()).toEqual(["First"]);
    expect(undoLatest()).toBe(true);
    await settle();
    expect(p.writes).toEqual([
      ["POST", "memory", { kind: "rule", text: "Second", scope: "board" }],
      ["PUT", "memory/r2", { text: "Third" }],
      ["DELETE", "memory/r2"],
      ["POST", "learned/changes/c_gone/undo", {}],
    ]);
  } finally { p.close(); }
});

test("a rule left out of work that runs alone says so, and can be given to every run", async () => {
  let rules = [rule("r1", "Ask first", { withUser: true }), rule("r2", "Look twice")];
  let refuse = true;
  const p = await page((url, method, body) => {
    if (method === "PUT" && refuse) return Response.json({ error: "Disk is full" }, { status: 500 });
    if (method === "PUT") { rules = rules.map((r) => (r.id === "r1" ? { ...r, ...body } : r)); return { ...rules[0], changeId: "c", moved: [] }; }
    return url === "memory" ? view({ rules }) : learned();
  });
  const box = () => p.dialog().querySelector<HTMLInputElement>("input[type=checkbox]");
  const pick = async (kind: string) => { p.dialog().querySelector<HTMLInputElement>(`input[value=${kind}]`)!.click(); await settle(); };
  try {
    expect(p.button("Ask first").textContent).toBe("Ask firstYou wrote it, 17 Dec, only when you’re there");
    expect(p.button("Look twice").textContent).toBe("Look twiceYou wrote it, 17 Dec");
    expect(p.host.querySelector("[aria-label=Rules] p")!.textContent).toBe("In the prompt in full");
    expect(p.host.textContent).not.toContain("every teammate");
    // No box without the mark, nor on a new line.
    await p.click("Look twice");
    await p.click("Edit");
    expect(box()).toBeNull();
    expect(p.dialog().textContent).not.toContain("Always");
    await p.click("Cancel");
    await p.click("Add");
    expect(box()).toBeNull();
    await p.click("Cancel");

    await p.click("Ask first");
    await p.click("Edit");
    expect(box()!.checked).toBe(true);
    expect(box()!.closest("label")!.textContent).toContain("Only when you’re there");
    expect(p.button("Save").disabled).toBe(true);
    // A fact has no mark: the box goes, and comes back as he left it.
    box()!.click();
    await settle();
    await pick("fact");
    expect(box()).toBeNull();
    await pick("rule");
    expect(box()!.checked).toBe(false);
    await p.click("Save");
    expect(p.dialog().querySelector("[role=alert]")!.textContent).toContain("Disk is full");
    expect(box()!.checked).toBe(false);
    refuse = false;
    await p.click("Save");
    expect(p.writes).toEqual([["PUT", "memory/r1", { withUser: false }], ["PUT", "memory/r1", { withUser: false }]]);
    expect(p.button("Ask first").textContent).toBe("Ask firstYou wrote it, 17 Dec");
    await p.click("Edit");
    expect(box()).toBeNull();
  } finally { p.close(); }
});

test("a marked rule made a fact, or given new words, doesn't send its mark", async () => {
  const p = await page((url, method, body) => (method !== "GET" ? { ...rule("r1", "x"), ...body, changeId: "c" } : url === "memory" ? view({ rules: [rule("r1", "Ask first", { withUser: true })] }) : learned()));
  try {
    await p.click("Ask first");
    await p.click("Edit");
    await p.type("#mem-text", "Ask before");
    await p.click("Save");
    await p.click("Edit");
    p.dialog().querySelector<HTMLInputElement>("input[type=checkbox]")!.click();
    await settle();
    p.dialog().querySelector<HTMLInputElement>("input[value=fact]")!.click();
    await settle();
    await p.click("Save");
    expect(p.writes).toEqual([["PUT", "memory/r1", { text: "Ask before" }], ["PUT", "memory/r1", { kind: "fact" }]]);
  } finally { p.close(); }
});

test("a fact gets a title and a topic, and a rule can become one", async () => {
  const p = await page((url, method, body) => (method !== "GET" ? { ...fact("f_9", "Prices", "T"), ...body, changeId: "c" } : url === "memory" ? view({ rules: [rule("r1", "The shop opens at nine")], facts: [fact("f_1", "Shop", "Where")] }) : learned()));
  try {
    await p.click("The shop opens");
    await p.click("Edit");
    p.dialog().querySelector<HTMLInputElement>("input[value=fact]")!.click();
    await settle();
    expect([...p.dialog().querySelectorAll("option")].map((o) => o.value)).toEqual(["Shop"]);
    await p.type("#mem-title", "Opening hours");
    await p.type("#mem-topic", "Shop");
    await p.click("Save");
    expect(p.writes).toEqual([["PUT", "memory/r1", { kind: "fact", title: "Opening hours", topic: "Shop" }]]);
  } finally { p.close(); }
});

test("the changes: new ones counted until opened, Undo where it can be, and Clean up now", async () => {
  let state = learned({ newCount: 2, cleanedAt: "2026-12-20T03:00:00.000Z", changes: [
    { id: "a", at: "2026-12-20T10:00:00.000Z", kind: "saved", slug: "sample", text: "Look twice", old: [], by: "board", undo: true, sources: [{ kind: "ticket", slug: "sample", id: "t_1", title: "Doors", by: "you", at: "", quote: "", key: "t_1" }] },
    { id: "b", at: "2026-12-19T10:00:00.000Z", kind: "merged", slug: "sample", text: "Both in one", old: ["One", "Two"], why: "They say the same.", by: "claude", undo: true },
    { id: "c", at: "2026-12-19T10:00:00.000Z", kind: "clash", slug: "sample", text: "x", old: ["Ask first", "Never ask"], why: "One says ask.", by: "claude", undo: false },
  ] });
  const p = await page((url) => {
    if (url === "learned/seen") state = { ...state, newCount: 0 };
    if (url === "learned/clean") state = { ...state, cleaning: true };
    if (url === "learned/changes/b/undo") state = { ...state, changes: state.changes.map((c: any) => (c.id === "b" ? { ...c, undoneAt: "now" } : c)) as never[] };
    return url === "memory" ? view() : state;
  });
  try {
    expect(p.button("Clean-up and changes").textContent).toBe("Clean-up and changes2 new");
    expect(p.writes).toEqual([]);
    await p.click("Clean-up and changes");
    expect(p.button("Clean-up and changes").textContent).toBe("Clean-up and changes");
    expect(p.host.textContent).toContain("Runs every week. @claude merges repeats");
    const rows = [...p.host.querySelectorAll<HTMLElement>(".mem-change")];
    expect(rows.map((r) => r.querySelector(".mem-t")!.textContent)).toEqual(["Saved “Look twice”", "Merged 2 lines into “Both in one”", "These two rules don’t agree. Change or forget one of them."]);
    expect(rows[0].querySelector(".tp-muted")!.textContent).toBe("20 Dec, you corrected this on “Doors”");
    expect(rows[1].querySelector(".tp-muted")!.textContent).toBe("19 Dec, clean-up: They say the same.");
    expect(p.button("Undo", rows[2])).toBeUndefined();
    await p.click("Undo", rows[1]);
    expect(p.button("Redo", p.host.querySelectorAll<HTMLElement>(".mem-change")[1])).toBeTruthy();
    await p.click("Clean up now");
    expect(p.button("Cleaning up…").disabled).toBe(true);
    expect(document.body.textContent).toContain("Clean-up started. It takes about a minute.");
    expect(p.writes.map((w) => w[1])).toEqual(["learned/seen", "learned/changes/b/undo", "learned/clean"]);
  } finally { p.close(); }
});

test("a memory that can't be read says so and tries again", async () => {
  let ok = false;
  const p = await page((url) => (url === "memory" && !ok ? Response.json({ error: "Offline" }, { status: 400 }) : url === "memory" ? view() : learned()));
  try {
    expect(p.host.textContent).toContain("Offline");
    expect(p.button("Add").disabled).toBe(true);
    ok = true;
    p.host.querySelector<HTMLButtonElement>(".load-banner button")!.click();
    await settle();
    expect(p.host.textContent).toContain("No rules yet.");
  } finally { p.close(); }
});

test("a background read keeps the last answer, and one for another board is ignored", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const pending: { ok: (v: string) => void; fail: (e: Error) => void }[] = [];
  const get = () => new Promise<string>((ok, fail) => pending.push({ ok, fail }));
  function Shared({ slug }: { slug: string }) {
    const { value, error, load } = useBoardRead(slug, get);
    return <button onClick={() => void load()}>{value}{error}</button>;
  }
  const render = (slug: string) => flushSync(() => root.render(<Shared slug={slug} />));
  try {
    render("a");
    pending[0].ok("first");
    await settle();
    host.querySelector("button")!.click();
    pending[1].fail(new Error("Unavailable"));
    await settle();
    expect(host.textContent).toBe("firstUnavailable");
    host.querySelector("button")!.click();
    render("b");
    expect(host.textContent).toBe("");
    pending[3].ok("second");
    pending[2].ok("late");
    await settle();
    expect(host.textContent).toBe("second");
  } finally {
    root.unmount();
    host.remove();
  }
});
