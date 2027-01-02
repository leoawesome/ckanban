import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} }, BroadcastChannel: undefined });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AutomationsDialog } = await import("./AutomationsDialog");
const { SchedulesDialog } = await import("./SchedulesDialog");
const { Toaster, dismissToast } = await import("../../components/toast");

const loop = (over = {}) => ({ id: "mail", name: "Mail watcher", enabled: true, state: "ok", problems: [], everyMinutes: 5, lastCheckedAt: null, lastError: null,
  service: "Mail", script: "echo", passes: [], passViews: [], lastItems: [], lastFound: 0, instructions: "Look", column: "backlog", askClaude: { on: false, prompt: "" }, ...over });
const schedule = { id: "digest", name: "Digest", title: "Digest", body: "", mode: "auto", cron: "0 9 * * *", summary: "Daily", enabled: true,
  skipIfRunning: true, tags: [], active: false, lastError: null, lastFiredAt: null, nextRunAt: null, teammate: null, provider: "claude", model: null, effort: null, partOf: null, browsers: null };

type Kind = "loops" | "schedules";
type Write = { method: string; path: string; body: any; reply: (r: Response) => Promise<void>; drop: () => Promise<void> };

/** One tab with its list; every save waits until the test answers it. `slowReads`: lists asked for from then on never answer. */
async function open(kind: Kind, run: (t: {
  writes: Write[]; click: (label: string) => Promise<void>; type: (selector: string, value: string) => Promise<void>; submit: () => Promise<void>; press: (selector: string) => Promise<void>;
  save: () => HTMLButtonElement | null; toasts: () => (string | null)[]; text: () => string; slowReads: () => void; saved: (over: object) => void; changes: (over: object) => Promise<void>;
}) => Promise<void>, first: object = {}) {
  const original = globalThis.fetch;
  const writes: Write[] = [];
  let row: any = kind === "loops" ? loop(first) : { ...schedule, ...first };
  let slow = false;
  const settle = () => act(async () => { await Bun.sleep(5); });
  globalThis.fetch = (async (path: string, init: RequestInit = {}) => {
    const url = new URL(path, location.href);
    const method = init.method ?? "GET";
    if (method !== "GET") return new Promise<Response>((resolve, reject) => writes.push({ method, path: url.pathname, body: init.body ? JSON.parse(String(init.body)) : null,
      reply: r => { resolve(r); return settle(); }, drop: () => { reject(new TypeError("Failed to fetch")); return settle(); } }));
    if (url.pathname.endsWith("/" + kind)) return slow ? new Promise(() => {}) : Response.json({ rows: [row], detail: row, total: 1, finished: 0, offset: 0, batch: null });
    if (url.pathname === "/api/passes") return Response.json({ passes: [{ id: "k1", name: "Post box", kind: "key", envName: "POST_KEY" }] });
    if (url.pathname === "/api/cron/preview") return Response.json({ valid: true, summary: "Daily at nine", next: [], error: null });
    if (url.pathname.endsWith("/teammates")) return Response.json({ teammates: [{ name: "pip", handle: "pip", runsOn: { ai: "claude" }, isDefault: true }] });
    if (url.searchParams.get("scope") === "routine") return Response.json({ total: 0, tickets: [] });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const shared = { profile: { slug: "fern", name: "Fern" } as any, boards: [{ slug: "fern", name: "Fern" }] as any, tickets: [], onOpenTicket() {} };
  const button = (label: string) => [...document.querySelectorAll<HTMLElement>("button")].filter(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label).at(-1);
  let tick = 0;
  const draw = () => act(async () => {
    root.render(createElement("div", null, createElement(Toaster), kind === "loops"
      ? createElement(AutomationsDialog, { ...shared, refreshKey: tick, onOpenConnections() {} })
      : createElement(SchedulesDialog, { ...shared, scheduleTick: tick, jobTick: 0, jobFilter: null, onJobFilter() {} })));
    await Bun.sleep(5);
  });
  try {
    await draw();
    await run({
      writes, slowReads: () => { slow = true; }, saved: over => { row = { ...row, ...over }; },
      // Changed from another side: the page hears of it and reads its list again.
      changes: async over => { row = { ...row, ...over }; tick++; await draw(); await act(async () => { await Bun.sleep(320); }); },
      click: async label => { const b = button(label); if (!b) throw Error(`no button ${label}`); await act(async () => { b.click(); await Bun.sleep(5); }); },
      type: (selector, value) => act(async () => {
        const el = document.querySelector<HTMLInputElement>(selector)!;
        Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }),
      press: selector => act(async () => { const el = document.querySelector<HTMLElement>(selector); if (!el) throw Error(`no ${selector}`); el.click(); await Bun.sleep(5); }),
      submit: () => act(async () => { document.querySelector(".modal form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); }),
      save: () => document.querySelector<HTMLButtonElement>('.modal button[type="submit"]'),
      toasts: () => [...document.querySelectorAll(".toast-text")].map(e => e.textContent),
      text: () => document.body.textContent ?? "",
    });
  } finally {
    await act(async () => root.unmount());
    for (let i = 0; i < 200; i++) dismissToast(i);
    await Bun.sleep(130);
    host.remove();
    globalThis.fetch = original;
  }
}

const NAME: Record<Kind, string> = { loops: '[aria-label="Automation name"]', schedules: '[placeholder="Monday order list"]' };
const HEAD: Record<Kind, string> = { loops: "automation", schedules: "schedule" };
const answer = (kind: Kind, over = {}) => Response.json(kind === "loops" ? loop(over) : { ...schedule, ...over });
const failed = () => Response.json({ error: "Disk is full" }, { status: 500 });

for (const kind of ["loops", "schedules"] as const) for (const make of [false, true]) {
  const what = `${make ? "new" : "edited"} ${HEAD[kind]}`;
  const start = async (t: { click: (l: string) => Promise<void>; type: (s: string, v: string) => Promise<void> }) => {
    if (!make) await t.click("Edit");
    else if (kind === "schedules") await t.click("New schedule");
    else { await t.click("New automation"); await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(b => b.textContent?.includes("Write it yourself"))!.click(); await Bun.sleep(5); }); }
    await t.type(NAME[kind], "Morning round");
    if (make && kind === "loops") await t.type(".auto-script", "# example\necho ok");
    if (make && kind === "schedules") await t.type('[placeholder="Order list {date}"]', "Round");
    await act(async () => { await Bun.sleep(240); }); // the timing check
  };

  test(`${what}: Save spins at once, sends once, then closes and says it saved without waiting for the list`, () => open(kind, async t => {
    await start(t);
    t.slowReads();
    await t.submit();
    const save = t.save()!;
    expect(save.textContent).toBe("Saving…");
    expect(save.querySelector(".spinner")).not.toBeNull();
    expect(save.getAttribute("aria-busy")).toBe("true");
    expect(save.disabled).toBe(false); // stays readable, and keeps the keyboard's place
    expect(document.activeElement).toBe(save);
    await act(async () => save.click());
    await t.submit();
    expect(t.writes).toHaveLength(1);
    expect(t.writes[0]!.method).toBe(make ? "POST" : "PATCH");
    expect(t.toasts()).toEqual([]);
    await t.writes[0]!.reply(answer(kind, { name: "Morning round" }));
    expect(document.querySelector(".modal")).toBeNull();
    expect(t.toasts()).toEqual(['Saved "Morning round"']);
    expect(t.text()).not.toContain("Discard changes?");
  }));

  test(`${what}: a failed save keeps the window, the edits and the error, and Save works again`, () => open(kind, async t => {
    await start(t);
    await t.submit();
    await t.writes[0]!.reply(failed());
    expect(document.querySelector<HTMLInputElement>(NAME[kind])!.value).toBe("Morning round");
    expect(document.querySelector(".modal")!.textContent).toContain("Disk is full");
    expect(t.toasts()).toEqual([]);
    expect(t.save()!.querySelector(".spinner")).toBeNull();
    // Still unsaved: closing asks.
    await t.click("Close");
    expect(t.text()).toContain("Discard changes?");
    await act(async () => { [...document.querySelectorAll<HTMLElement>("button")].filter(b => b.textContent?.startsWith("Cancel")).at(-1)!.click(); });
    expect(t.text()).not.toContain("Discard changes?");
    await t.submit();
    expect(t.writes).toHaveLength(2);
    await t.writes[1]!.reply(answer(kind, { name: "Morning round" }));
    expect(document.querySelector(".modal")).toBeNull();
    expect(t.toasts()).toEqual(['Saved "Morning round"']);
  }));

  test(`${what}: closed while saving, the result still shows`, () => open(kind, async t => {
    for (const end of ["ok", "error", "no answer"] as const) {
      await start(t);
      await t.submit();
      await t.click("Close");
      expect(document.querySelector(".modal")).toBeNull();
      const write = t.writes.at(-1)!;
      if (end === "ok") {
        // Another window opened meanwhile stays open.
        await t.click("Edit");
        await write.reply(answer(kind));
        expect(document.querySelector(".modal")).not.toBeNull();
        expect(t.toasts()).toEqual(['Saved "Morning round"']);
        await t.click("Close");
      } else if (end === "error") {
        await write.reply(failed());
        expect(t.toasts().at(-1)).toBe('Couldn\'t save "Morning round": Disk is full');
      } else {
        await write.drop();
        expect(t.toasts().at(-1)).toStartWith('Couldn\'t save "Morning round": ');
        expect(t.toasts().at(-1)).not.toContain("Disk is full");
      }
    }
  }));
}

for (const kind of ["loops", "schedules"] as const) test(`the page behind shows a saved ${HEAD[kind]}'s new values`, () => open(kind, async t => {
  await t.click("Edit");
  await t.type(NAME[kind], "Evening round");
  await act(async () => { await Bun.sleep(240); });
  await t.submit();
  t.saved({ name: "Evening round" });
  await t.writes[0]!.reply(answer(kind, { name: "Evening round" }));
  expect(document.querySelector(".routine-item strong")).not.toBeNull();
  expect([...document.querySelectorAll(".routine-item strong")].map(e => e.textContent)).toContain("Evening round");
  expect(document.querySelector(".routine-content h2")!.textContent).toBe("Evening round");
}));

test("Save this version closes and confirms too", () => open("loops", async t => {
  await t.click("Edit");
  expect(t.save()!.textContent).toBe("Save this version");
  await t.submit();
  await t.writes[0]!.reply(answer("loops"));
  expect(document.querySelector(".modal")).toBeNull();
  expect(t.toasts()).toEqual(['Saved "Mail watcher"']);
}, { state: "script_changed", problems: ["The script changed"] }));

for (const kind of ["schedules", "loops"] as const) {
  const select = () => document.querySelector<HTMLSelectElement>("select.feature-picker")!;
  const options = () => [...select().options].map(o => o.text);

  test(`${HEAD[kind]}: a finished feature the page didn't load is named, and stays in the list`, () => open(kind, async t => {
    await t.click("Edit");
    expect(select().selectedOptions[0].text).toBe("Winter sale");
    await act(async () => { select().value = ""; select().dispatchEvent(new Event("change", { bubbles: true })); });
    expect(options()).toEqual(["Its own card", "Winter sale"]);
    expect(select().value).toBe("");
  }, { partOf: "t_old", partOfTitle: "Winter sale" }));

  test(`${HEAD[kind]}: a deleted feature is still called gone`, () => open(kind, async t => {
    await t.click("Edit");
    expect(select().selectedOptions[0].text).toBe("A ticket that no longer exists");
  }, { partOf: "t_old", partOfTitle: null }));
}

test("Run now says what happened as the usual short message, not as a line that stays in the page", () => open("schedules", async (t) => {
  for (const [kind, says] of [["fired", "Ticket created and started: Digest"], ["skipped", "Skipped, the previous one isn't finished: Digest"]] as const) {
    await t.click("Run now");
    await t.writes.at(-1)!.reply(Response.json({ entry: { kind }, schedule }));
    expect(t.toasts()).toContain(says);
    expect(document.querySelector(".routine-content")!.textContent).not.toContain(says);
  }
}));

const OTHERS = {
  schedules: { name: "Digest", title: "New title", body: "The AI's text", cron: "30 6 * * *", tags: ["ai"], quiet: true },
  loops: { name: "Mail watcher", enabled: false, service: "Post", script: "echo new", everyMinutes: 60, column: "ready", autoStart: true, askClaude: { on: true, prompt: "Is it urgent?" }, instructions: "The AI's text" },
};
for (const kind of ["schedules", "loops"] as const) {
  test(`${HEAD[kind]}: Save sends only the changed name, also after a failed save, so what an AI changed meanwhile stays`, () => open(kind, async t => {
    await t.click("Edit");
    t.saved(OTHERS[kind]);
    await t.type(NAME[kind], "Morning round");
    await act(async () => { await Bun.sleep(240); });
    await t.submit();
    expect(t.writes[0]!.body).toEqual({ name: "Morning round" });
    await t.writes[0]!.reply(failed());
    await t.submit();
    expect(t.writes[1]!.body).toEqual({ name: "Morning round" });
  }));

  test(`${HEAD[kind]}: Save with nothing changed, or changed and put back, sends no old values`, () => open(kind, async t => {
    await t.click("Edit");
    await act(async () => { await Bun.sleep(240); });
    await t.type(NAME[kind], "Other");
    await t.type(NAME[kind], ` ${kind === "loops" ? "Mail watcher" : "Digest"} `);
    await t.submit();
    expect(t.writes[0]!.body).toEqual({});
  }));
}

test("schedule: emptied fields, a list and the timing are sent when they changed", () => open("schedules", async t => {
  await t.click("Edit");
  await t.type(".modal .desc-edit textarea, .modal textarea", "");
  await t.click("Remove tag news");
  await t.type('.modal input[type="time"]', "07:15");
  await act(async () => { await Bun.sleep(240); });
  await t.submit();
  expect(t.writes[0]!.body).toEqual({ body: "", tags: [], cron: "15 7 * * *" });
}, { body: "Collect notes", tags: ["news"] }));

test("automation: the switch, an emptied note and where tickets go; the column always goes with \"start by itself\"", () => open("loops", async t => {
  await t.click("Edit");
  await t.press('.modal [role="switch"]');
  await t.press('.modal input[type="radio"][name$="-column"]'); // Backlog, which also ends "start by itself"
  await t.submit();
  expect(t.writes[0]!.body).toEqual({ enabled: false, column: "backlog", autoStart: false });
}, { column: "ready", autoStart: true }));

test("automation: the check question and its on or off are sent one by one", () => open("loops", async t => {
  await t.click("Edit");
  await t.press('.modal input[type="radio"][name$="-ask"]');
  await t.submit();
  expect(t.writes[0]!.body).toEqual({ askClaude: { on: false } });
}, { askClaude: { on: true, prompt: "Is it urgent?" } }));

test("automation: a changed script that waits for him is always sent, also untouched, with what else he changed", () => open("loops", async t => {
  await t.click("Edit");
  await t.submit();
  expect(t.writes[0]!.body).toEqual({ script: "echo changed" });
  await t.writes[0]!.reply(failed());
  await t.type(NAME.loops, "Post watcher");
  await t.submit();
  expect(t.writes[1]!.body).toEqual({ name: "Post watcher", script: "echo changed" });
}, { state: "script_changed", problems: ["The script changed"], script: "echo changed" }));

test("automation: a connection he adds takes the script he read along, so none he didn't see runs with it", () => open("loops", async t => {
  await t.click("Edit");
  t.saved({ script: "echo swapped by an AI" });
  await t.click("How it checks");
  await act(async () => { [...document.querySelectorAll("label")].find(l => l.textContent?.includes("Post box"))!.querySelector("input")!.click(); });
  await t.submit();
  expect(t.writes[0]!.body).toEqual({ passes: ["k1"], script: "echo" });
}));

const scriptBox = () => document.querySelector<HTMLTextAreaElement>(".auto-script")!.value;
const CHANGED = { state: "script_changed", problems: ["The script changed"] };

test("automation: a script that changes while the form is open shows its new text, and Save sends that", () => open("loops", async t => {
  await t.click("Edit");
  await t.type(NAME.loops, "Post watcher");
  await t.changes({ script: "echo two", ...CHANGED });
  expect(scriptBox()).toBe("echo two");
  expect(t.text()).toContain("Read it below");
  await t.submit();
  expect(t.writes[0]!.body).toEqual({ name: "Post watcher", script: "echo two" });
}));

test("automation: a new text he hasn't touched counts as no change of his", () => open("loops", async t => {
  await t.click("Edit");
  await t.changes({ script: "echo two" });
  await t.click("How it checks");
  expect(scriptBox()).toBe("echo two");
  expect(t.text()).toContain("This is the new version");
  await t.submit();
  expect(t.writes[0]!.body).toEqual({});
}));

for (const [why, first, before] of [
  ["he edited it", {}, (t: any) => t.type(".auto-script", "echo mine")],
  ["it already waited for him to read it", { ...CHANGED, script: "echo mine" }, async () => {}],
  ["he added a connection to the one he read", { script: "echo mine" }, () => act(async () => { [...document.querySelectorAll("label")].find(l => l.textContent?.includes("Post box"))!.querySelector("input")!.click(); })],
] as const) test(`automation: a changed script never swaps the text when ${why}; one press shows it`, () => open("loops", async t => {
  await t.click("Edit");
  await t.click("How it checks");
  await before(t);
  await t.changes({ script: "echo two", ...CHANGED });
  expect(scriptBox()).toBe("echo mine");
  expect(t.text()).not.toContain("Read it below");
  expect(t.text()).toContain("Save keeps that one");
  await t.submit();
  expect(t.writes[0]!.body.script).toBe("echo mine");
  await t.writes[0]!.reply(failed());
  await t.click("Show the new version");
  expect(scriptBox()).toBe("echo two");
  expect(t.text()).toContain("Read it below");
  await t.submit();
  expect(t.writes[1]!.body.script).toBe("echo two");
}, first));

test("automation: an edited script is sent, an untouched one isn't", () => open("loops", async t => {
  await t.click("Edit");
  await t.click("How it checks");
  await t.type(".auto-script", "echo mine");
  await t.submit();
  expect(t.writes[0]!.body).toEqual({ script: "echo mine" });
}));

test("schedule deleted meanwhile: a plain sentence, and the form keeps its text", () => open("schedules", async t => {
  await t.click("Edit");
  await t.type(NAME.schedules, "Morning round");
  await act(async () => { await Bun.sleep(240); });
  await t.submit();
  await t.writes[0]!.reply(Response.json({ error: "schedule digest not found" }, { status: 404 }));
  expect(t.text()).toContain("This schedule was deleted. Copy your text before you close.");
  expect(t.text()).not.toContain("not found");
  expect(document.querySelector<HTMLInputElement>(NAME.schedules)!.value).toBe("Morning round");
  await t.submit();
  await t.click("Close");
  await t.writes[1]!.reply(Response.json({ error: "schedule digest not found" }, { status: 404 }));
  expect(t.toasts()).toContain('Couldn\'t save "Morning round": This schedule was deleted.');
}));

const found = () => Response.json({ found: 1, items: [{ id: "a", title: "Blue parcel" }], stderr: "trace" });

for (const edit of ["script", "connection", "retest"]) test(`automation: clear the whole result on ${edit}`, () => open("loops", async t => {
  await t.click("Edit");
  await t.click("How it checks");
  await t.click("Test");
  await t.writes[0]!.reply(found());
  expect(t.text()).toContain("Found 1 item");
  if (edit === "script") {
    await t.type(".auto-script", "exit 3");
    await t.type(".auto-script", "echo");
  } else if (edit === "connection") await t.press(".auto-conn input");
  else await t.click("Test");
  expect(t.text()).not.toMatch(/Found 1 item|Blue parcel|Error output/);
}));

for (const late of ["answer", "error"]) test(`automation: ignore a late ${late} after an edit`, () => open("loops", async t => {
  await t.click("Edit");
  await t.click("How it checks");
  await t.click("Test");
  await t.type(".auto-script", "exit 3");
  const released = !t.save()!.disabled;
  await t.writes[0]!.reply(late === "answer" ? found() : failed());
  expect(t.text()).not.toMatch(/Found 1 item|Blue parcel|Disk is full/);
  expect(released).toBe(true);
}));

test("automation: an old test cannot end the next test", () => open("loops", async t => {
  await t.click("Edit");
  await t.click("How it checks");
  await t.click("Test");
  await t.press(".auto-conn input");
  await t.click("Test");
  await t.writes[0]!.reply(failed());
  expect(t.text()).toContain("Testing…");
  expect(t.text()).not.toContain("Disk is full");
  await t.writes[1]!.reply(found());
  expect(t.text()).toContain("Found 1 item");
}));

test("automation: saved comments allow rename but explain why Test is off", () => open("loops", async t => {
  await t.click("Edit");
  await t.type(NAME.loops, "Blue");
  await t.click("How it checks");
  expect(t.save()!.disabled).toBe(false);
  expect(document.querySelector(".auto-foot-note.why")?.textContent).toBe("Add a command under How it checks. Lines starting with # don't run.");
  await t.click("Test");
  expect(t.writes).toHaveLength(0);
}, { script: "# old" }));

for (const choice of ["Cancel", "Delete"]) test(`automation: ${choice} in the delete question never saves edits`, () => open("loops", async t => {
  await t.click("Edit");
  await t.type(NAME.loops, "Blue");
  await t.click("Delete");
  await t.press(choice === "Cancel" ? ".confirm-actions .ghost" : ".confirm-actions .danger");
  expect(t.writes.map(w => w.method)).toEqual(choice === "Cancel" ? [] : ["DELETE"]);
}));

test("automation: a script refresh drops the pending result", () => open("loops", async t => {
  await t.click("Edit");
  await t.click("How it checks");
  await t.click("Test");
  await t.changes({ script: "echo refreshed" });
  expect(document.querySelector<HTMLTextAreaElement>(".auto-script")!.value).toBe("echo refreshed");
  await t.writes[0]!.reply(found());
  expect(t.text()).not.toContain("Blue parcel");
}));
