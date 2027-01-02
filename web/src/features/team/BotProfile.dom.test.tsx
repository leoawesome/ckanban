import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import { until } from "../../lib/pageWait";
GlobalRegistrator.register({ width: 390, height: 844 });
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
afterAll(() => GlobalRegistrator.unregister());
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { BotEditor, BotProfile } = await import("./BotProfile");
let accounts = 0;
const layout = ({ chat, status, setup, knowledge, routines, more }: import("./TeammatePage").ProfileParts) =>
  <>{chat}{status}{setup}{knowledge}{routines}{more}</>;
const { ScheduleRoutines } = await import("./BotRoutines");
const { BotNavigation } = await import("./botHome");
const { Toaster } = await import("../../components/toast");

test("a new teammate looks around only when that is switched on", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    flushSync(() => root.render(<BotEditor slug="red" ais={[]} saved={() => {}} onClose={() => {}} />));
    const checks = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(checks.map((c) => c.checked)).toEqual([false]);
    checks[0].click();
    expect(checks.map((c) => c.checked)).toEqual([true]);
  } finally {
    root.unmount();
  }
});

test("Team and Schedules share the routine revision and open only an editable draft on this board", async () => {
  const original = globalThis.fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const requests: { path: string; body: any }[] = [];
  const agent = { provider: "claude", effort: null, model: null };
  const profile = { name: "pip", label: "Pip", agent, does: "" };
  const page = { text: "", revision: 0 };
  const home = {
    profile,
    snapshot: { soul: { text: "Try the phone first.", revision: 1 }, boardSoul: page },
    access: { agent, connections: [] },
    activity: { idle: true, cursor: 0 },
    revision: 17,
  };
  const suggestion = {
    board: "red",
    key: "a",
    action: "Review change",
    reason: "Layout updated",
    source: "project",
    reference: { label: "Fix filters" },
  };
  const view = {
    revision: 3,
    look: { enabled: true, cadence: "4h", mode: "suggest", when: "work", where: "all", instructions: "" },
    sources: { details: [] },
    suggestions: [suggestion, { ...suggestion, board: "blue", action: "Private" }],
  };
  let draft = "";
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push({ path, body });
    if (body.action === "set") {
      view.revision++;
      Object.assign(view.look, body.settings);
    }
    if (body.action === "draft")
      return Response.json({ profile: "red", teammate: "bot1", title: suggestion.action, body: suggestion.reason });
    return Response.json(path.endsWith("/routines") ? view : home);
  }) as any;
  const toggles = () => [...document.querySelectorAll<HTMLButtonElement>('[role="switch"][aria-label="Look around"]')];
  try {
    root.render(
      <BotNavigation.Provider
        value={{
          draft: (d) => {
            draft = d.title;
          },
          schedules() {},
          connections() {},
        }}
      >
        <BotProfile slug="red" id="bot1" ais={[]} refreshTeam={() => {}} onAccounts={() => { accounts++; }} layout={layout} />
        <ScheduleRoutines slug="red" boardName="Red" bots={[{ value: "bot1", label: "Pip", name: "bot1", handle: "pip" }]} initial="bot1" />
      </BotNavigation.Provider>,
    );
    await until(() => toggles().length === 2);
    expect(document.body.innerText).not.toContain("Private");
    expect(document.body.innerText).toContain("Fix filters");
    // Its instructions are on the page; what it knows is the memory every teammate shares.
    expect(document.body.innerText).toContain("Its own instructions");
    expect(document.body.innerText).toContain("Try the phone first.");
    for (const name of ["Runs on", "Home board", "Its own instructions", "Schedules", "Access and activity", "Claude accounts"]) {
      expect([...document.querySelectorAll("button.tp-ln")].some(b => b.textContent!.startsWith(name))).toBe(true);
    }
    const access = [...document.querySelectorAll<HTMLButtonElement>("button.tp-ln")].find(b => b.textContent === "Access and activity")!;
    access.click();
    const close = await until(() => document.querySelector<HTMLButtonElement>(".modal .icon-btn"));
    expect(document.querySelector(".modal")!.textContent).toContain("Connections");
    close.click();
    expect(document.querySelectorAll('[role="switch"]')).toHaveLength(2);
    toggles()[1].click();
    await until(() => toggles().every((b) => b.getAttribute("aria-checked") === "false"));
    expect(requests.find((r) => r.body.action === "set")?.body).toEqual({
      action: "set",
      revision: 3,
      job: "look",
      settings: { enabled: false },
    });
    expect(draft).toBe("");
    [...document.querySelectorAll("button")].find((b) => b.textContent === "Open in New ticket")!.click();
    await until(() => draft);
    expect(draft).toBe("Review change");
    expect(requests.every((r) => r.path.startsWith("/api/profiles/red/bot-homes/bot1"))).toBe(true);
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});

test("home retry sends only the saved token and replaces the incomplete status", async () => {
  const original = globalThis.fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const agent = { provider: "claude", effort: null, model: null };
  const page = { text: "", revision: 0 };
  const requests: unknown[] = [];
  const source = globalThis.EventSource;
  globalThis.EventSource = class extends EventTarget { close() {} } as any;
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    if (path.endsWith("/message")) {
      requests.push(JSON.parse(String(init.body)));
      return Response.json({});
    }
    const complete = requests.length > 0;
    if (path.includes("/conversation")) return Response.json({
      start: 0,
      entries: [
        { role: "user", text: "Original question", uuid: "1" },
        { role: "assistant", uuid: "2", ...(complete ? { text: "Finished reply" }
          : { text: "Reply incomplete.", incomplete: true, retry: "attempt" }) },
      ],
    });
    if (path.endsWith("/routines")) return Response.json({ look: {}, sources: { details: [] }, suggestions: [] });
    return Response.json({
      profile: { name: "pip", label: "Pip", agent, does: "" },
      snapshot: { soul: { text: "Try the phone first.", revision: 1 }, boardSoul: page },
      access: { agent, connections: [] },
      activity: { idle: true, cursor: Number(complete) },
      chat: { id: "homebot1", homeRetry: complete ? undefined : "attempt" },
    });
  }) as any;
  const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
  try {
    root.render(<BotProfile slug="red" id="bot1" ais={[]} refreshTeam={() => {}} onAccounts={() => { accounts++; }} layout={layout} />);
    // Chat is there but off until the profile is read: a click before that does nothing.
    const usable = (label: string) => until(() => [button(label)].find((b) => b && !b.disabled), undefined, `the button ${label}, switched on`);
    (await usable("Chat")).click();
    (await usable("Retry last question with Claude")).click();
    await until(() => document.body.innerText.includes("Finished reply"));
    expect(requests).toEqual([{ retry: "attempt" }]);
    expect(document.body.innerText.match(/Original question/g)).toHaveLength(1);
    expect(document.body.innerText).not.toContain("Reply incomplete");
    expect(button("Retry last question with Claude")).toBeUndefined();
  } finally {
    root.unmount();
    globalThis.EventSource = source;
    globalThis.fetch = original;
  }
});

test("saving a teammate's own instructions says Saved beside that Save, also after an Undo", async () => {
  const original = globalThis.fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const agent = { provider: "claude", effort: null, model: null };
  const snapshot = { soul: { text: "Old", revision: 1 }, boardSoul: { text: "", revision: 0 } };
  let refuse = true;
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (path.endsWith("/history")) return Response.json({ changes: [{ revision: 1, text: "Old", kind: "edit", at: 1 }], next: null });
    if (path.endsWith("/edit") || path.endsWith("/undo")) {
      if (refuse) return Response.json({ error: "No" }, { status: 400 });
      snapshot.soul = { text: body.text ?? "Old", revision: snapshot.soul.revision + 1 };
      return Response.json({});
    }
    if (path.endsWith("/routines")) return Response.json({ look: {}, sources: { details: [] }, suggestions: [] });
    return Response.json({ profile: { name: "pip", label: "Pip", agent, does: "" }, snapshot: structuredClone(snapshot), access: { agent, connections: [] }, activity: { idle: true, cursor: 0 }, revision: 1 });
  }) as any;
  const buttons = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent!.trim() === label);
  const notes = () => [...document.querySelectorAll(".bot-actions .saved-note")].map((n) => n.textContent);
  try {
    root.render(<BotProfile slug="red" id="bot1" ais={[]} refreshTeam={() => {}} onAccounts={() => { accounts++; }} layout={layout} />);
    (await until(() => [...document.querySelectorAll<HTMLButtonElement>("button.tp-ln")].find(b => b.textContent!.startsWith("Its own instructions")))).click();
    const area = await until(() => document.querySelector<HTMLTextAreaElement>(".modal textarea"));
    expect(notes()).toEqual(["", ""]);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "New");
    area.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => !buttons("Save")[0].disabled);
    buttons("Save")[0].click();
    await until(() => document.querySelector(".modal [role=alert]"));
    expect(notes()).toEqual(["", ""]);
    refuse = false;
    buttons("Save")[0].click();
    await until(() => notes()[0] === "✓ Saved");
    expect(notes()[1]).toBe("");
    await until(() => buttons("Save")[0].disabled && document.querySelector<HTMLTextAreaElement>(".modal textarea")!.value === "New");
    expect(notes()[0]).toBe("✓ Saved");
    await until(() => notes()[0] === "");
    buttons("History")[0].click();
    (await until(() => buttons("Undo this change")[0])).click();
    await until(() => notes()[0] === "✓ Saved");
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});

test("Home board: None at first, picked with the keyboard, saved with an Undo; a refusal stays in the window", async () => {
  const original = globalThis.fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const agent = { provider: "claude", effort: null, model: null };
  const boards = [{ slug: "red", name: "Flower shop" }, { slug: "old", name: "Attic", lessUsed: true }, { slug: "blue", name: "Bakery" }];
  const note = { text: "", revision: 0 };
  let homeBoard: { slug: string; name: string } | null = null, refuse = true, team = 0;
  const saved: unknown[] = [];
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    if (path === "/api/profiles") return Response.json(boards);
    if (path.endsWith("/bot1/home")) {
      if (refuse) return Response.json({ error: "The teammates changed. Try again." }, { status: 409 });
      const slug = JSON.parse(String(init.body)).homeBoard;
      saved.push(slug);
      homeBoard = boards.find((b) => b.slug === slug) ?? null;
      return Response.json({ homeBoard });
    }
    if (path.endsWith("/routines")) return Response.json({ look: {}, sources: { details: [] }, suggestions: [] });
    return Response.json({ profile: { name: "pip", label: "Pip", agent, does: "" }, homeBoard, snapshot: { soul: note, boardSoul: note }, access: { agent, connections: [] }, activity: { idle: true, cursor: 0 }, revision: 1 });
  }) as any;
  const all = <T extends HTMLElement>(q: string) => [...document.querySelectorAll<T>(q)];
  const button = (label: string) => all<HTMLButtonElement>("button").find((b) => b.textContent!.trim() === label)!;
  const row = () => all("button.tp-ln").find((b) => b.textContent!.startsWith("Home board"))!;
  const radios = () => all("[role=radiogroup] [role=radio]");
  try {
    root.render(<><BotProfile slug="red" id="bot1" ais={[]} refreshTeam={() => { team++; }} onAccounts={() => {}} layout={layout} /><Toaster /></>);
    (await until(row)).click();
    await until(() => radios().length === 4);
    expect(document.querySelector(".modal h3")!.textContent).toBe("Pip’s home board");
    expect(radios().map((r) => r.querySelector("b")!.textContent)).toEqual(["No home board", "Flower shop", "Bakery", "Attic"]);
    expect(radios()[0].getAttribute("aria-checked")).toBe("true");
    expect(button("Save").disabled).toBe(true);
    expect(document.querySelector(".modal .tp-hint")).toBeNull();
    const arrow = () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    radios()[0].focus();
    arrow();
    await until(() => radios()[1].getAttribute("aria-checked") === "true");
    arrow();
    await until(() => radios()[2].getAttribute("aria-checked") === "true");
    expect(document.querySelector(".modal .tp-hint")!.textContent).toStartWith("Your chat with Pip happens in Bakery.");
    button("Save").click();
    await until(() => document.querySelector(".modal [role=alert]")?.textContent?.includes("Try again"));
    refuse = false;
    button("Save").click();
    await until(() => !document.querySelector(".modal") && row().textContent!.includes("Bakery"));
    expect(document.querySelector(".toast")!.textContent).toContain("Pip’s home is Bakery");
    all<HTMLButtonElement>(".toast button").find((b) => b.textContent!.startsWith("Undo"))!.click();
    await until(() => row().textContent === "Home boardNone");
    expect(saved).toEqual(["blue", null]);
    expect(team).toBe(2);
  } finally {
    root.unmount();
    document.body.innerHTML = "";
    globalThis.fetch = original;
  }
});

test("matching derived faces include the user, exclude self and require both parts", async () => {
  const { takenBy } = await import("./EditAppearance");
  const state = {
    profile: { name: "pip", label: "Pip", does: "", agent: { provider: "claude", effort: null, model: null } },
    faces: {}, people: [{ id: "demo62", label: "Sunny" }],
  };
  expect(takenBy(state, "pip", { animal: "frog", tile: "forest" })).toBe("Sunny has this same face.");
  expect(takenBy(state, "demo62", { animal: "frog", tile: "forest" })).toBe("");
  expect(takenBy(state, "pip", { animal: "frog", tile: "sky" })).toBe("");
  expect(takenBy(state, "pip", { animal: "penguin", tile: "sky" })).toBe("You have this same face.");
});

test("Chat settings open this teammate's rules and make it main only on Chat", async () => {
  const original = globalThis.fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const agent = { provider: "claude", effort: null, model: null };
  const page = { text: "", revision: 0 };
  const mate = { bot: "bot1", label: "Pip", main: false };
  const previous = { bot: "bot2", label: "Moss", main: true };
  const state = { on: true, chats: [previous, mate] };
  const saves: unknown[] = [];
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    if (path.endsWith("/bot1/rules")) return Response.json({ ...page, text: "Ask first", undo: null });
    if (path.endsWith("/api/chat-page")) {
      saves.push(JSON.parse(String(init.body)));
      return Response.json({ ...state, chats: [{ ...mate, main: true }, { ...previous, main: false }] });
    }
    if (path.endsWith("/routines")) return Response.json({ look: {}, sources: { details: [] }, suggestions: [] });
    return Response.json({
      profile: { name: "pip", label: "Pip", agent, does: "" },
      snapshot: { soul: page, boardSoul: page }, access: { agent, connections: [] }, activity: { idle: true, cursor: 0 },
    });
  }) as any;
  const render = (next: any) => root.render(
    <BotNavigation.Provider value={{ draft() {}, connections() {}, schedules() {}, chatPage: { state: next, put: render, reload() {} } }}>
      <BotProfile slug="red" id="bot1" ais={[]} refreshTeam={() => {}} onAccounts={() => {}} layout={layout} />
      <Toaster />
    </BotNavigation.Provider>
  );
  const row = (title: string) => [...document.querySelectorAll<HTMLElement>(".tp-ln")].find((el) => el.textContent!.startsWith(title));
  try {
    render(state);
    (await until(() => row("Main teammate on Chat")?.querySelector("button"))).click();
    await until(() => saves.length);
    expect(saves).toEqual([{ main: "bot1" }]);
    await until(() => document.querySelector(".toast-action"));
    expect(row("Main teammate on Chat")?.tagName).toBe("DIV");
    expect(row("Main teammate on Chat")?.querySelector("button")).toBeNull();
    row("What it keeps in mind")!.click();
    await until(() => document.querySelector('[data-saved="Ask first"]'));
    expect(document.body.innerText).toContain("What Pip keeps in mind");
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});
