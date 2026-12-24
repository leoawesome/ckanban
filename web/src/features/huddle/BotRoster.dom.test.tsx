import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { HuddleRoles, RosterEntry, SquadDraft } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.EventSource = class { addEventListener() {} close() {} } as never;
window.matchMedia = ((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })) as never;
const roles = ["designer", "breaker", "blast-radius", "editor"].map(roleId => ({ roleId, label: roleId }));
const bots = ["pip", "sam"].map(name => ({ name, label: name, botId: name + "-id", mate: undefined }));
const data = { defaultBotId: bots[0].botId, bots, roles } satisfies HuddleRoles;
let saved: SquadDraft | undefined;
globalThis.fetch = (async (url: string, opts?: RequestInit) => {
  if (url.endsWith("/squads")) {
    saved = JSON.parse(String(opts?.body)).squad;
    return Response.json({ squad: saved, teammates: { created: [], reused: [] } });
  }
  return Response.json(url.endsWith("/huddle-roles") ? data : { teammates: [], plans: { claude: {} } });
}) as never;

const { act, createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BotRoster, missing, sessions } = await import("./BotRoster");
const { TeamSquads } = await import("./HuddleTemplates");
const { rosterDraft, draftError, applyTemplate } = await import("./HuddleRoster");
const { personChips } = await import("../team/squadText");
const roster = roles.map(({ roleId }) => ({ botId: bots[0].botId, roleId }));
const custom = { botId: bots[1].botId, role: "Writer", prompt: "Check punctuation." };

test("four checks on one bot, a second bot, removal and limits", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  let rows: RosterEntry[] = [];
  function Picker() {
    const [draft, setDraft] = useState(rosterDraft<RosterEntry, "tagged" | "monitor">([]));
    rows = draft.rows.map(({ key, ...r }) => r);
    return createElement(BotRoster, { data, draft, setDraft });
  }
  await act(async () => root.render(createElement(Picker)));
  const click = (selector: string, i: number) => act(async () => { document.querySelectorAll<HTMLElement>(selector)[i].click(); });
  for (let i = 0; i < 4; i++) await click(".br-list input", i);
  expect(rows).toEqual(roster);
  expect(document.body.textContent).toContain("4 seats");
  await click("[aria-pressed]", 1);
  await click(".br-list input", 0);
  expect(rows[4]).toEqual({ botId: bots[1].botId, roleId: "designer" });
  await click("[aria-label^=Remove]", 0);
  expect(rows[0]).toEqual(roster[1]);
  await click(".br-col button.ghost", 0);
  expect(draftError(rosterDraft(rows))).toContain("instructions");
  expect(draftError(rosterDraft([...roster, ...roster]))).toContain("limit");
  expect(draftError(rosterDraft([{ botId: "pip-id" }]))).toBeNull();
  act(() => root.unmount());
});

test("saved setup survives editor save and reload, historical instructions and missing roles stay distinct", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const draft: SquadDraft = { name: "again", label: "Again", description: "", rounds: null, report: "", hostRules: "", maxCostUsd: 20, roster: [...roster, custom] };
  const noop = () => {};
  const show = async (n: number, rows: RosterEntry[]) => {
    await act(async () => root.render(createElement(TeamSquads, { slug: "roles", squads: [], loading: false, filtered: false,
      presets: [], usage: null, startHint: "", newRequest: 0, editRequest: { draft: { ...draft, roster: rows }, n },
      onChanged: noop, onStart: noop, onError: noop })));
  };
  await show(1, [{ preset: "qa" }, { botId: "pip-id", roleId: "lost", unavailable: true }]);
  expect(document.body.textContent).toContain("Enter custom instructions again");
  expect(document.body.textContent).toContain("lost");
  expect(document.querySelector<HTMLButtonElement>(".form-actions .primary")!.disabled).toBe(true);
  expect(missing({ botId: "gone" }, data)).toContain("archived");
  await show(2, draft.roster);
  expect(document.body.textContent).not.toContain("Enter custom instructions again");
  await act(async () => document.querySelector<HTMLButtonElement>(".form-actions .primary")!.click());
  expect(saved?.roster).toEqual(draft.roster);
  const loaded = applyTemplate(rosterDraft<RosterEntry>([]), JSON.parse(JSON.stringify(saved)));
  expect(sessions(loaded)).toBe("5 seats");
  expect(loaded.rows[4]).toMatchObject(custom);
  expect(personChips(loaded.rows, [], new Set()).some(c => c.isNew)).toBe(false);
  act(() => root.unmount());
});

test("the squad that started this room is not a second request to start it", async () => {
  const { HuddlePanel } = await import("./HuddlePanel");
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const errors: string[] = [];
  const noop = () => {};
  const h = { id: "h", status: "live", createdAt: new Date(2000).toISOString(), participants: [], findings: [], invited: [], seq: 0, maxParticipants: 8 };
  const show = (n: number) => act(async () => root.render(createElement(HuddlePanel, {
    slug: "roles", ticket: { id: "t" }, tickets: [], seed: { n, seed: { template: "again" } },
    state: { loaded: true, latest: h, huddle: h, messages: [], list: [h] },
    onError: (s: string) => errors.push(s), onOpenTicket: noop, onOpenOutput: noop, onSelect: noop, onOpenChat: noop,
  } as never)));
  await show(1000);
  expect(errors).toEqual([]);
  await show(3000);
  expect(errors[0]).toContain("already has an open huddle");
  act(() => root.unmount());
});

test("squad editor errors wrap on the Team page", async () => {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
  const team = document.body.appendChild(document.createElement("div"));
  team.className = "team tp";
  team.innerHTML = '<p class="tp-alert tp-pad-s" role="alert">Saving this squad is for the user only.</p><div class="tp-single"><div class="tt-edit"></div></div>';
  expect(getComputedStyle(team.querySelector("p")!).whiteSpace).not.toBe("nowrap");
  team.remove();
  style.remove();
});

const mine = { name: "review", label: "My review", description: "", source: "board", base: null, rounds: null, maxCostUsd: 5, report: "", hostRules: "", roster: [{ botId: bots[0].botId }] };
/** The Squads view with one squad; `asked` holds the deletes sent. */
async function squadsView(squad: object, fails = false) {
  const before = globalThis.fetch;
  const asked: string[] = [];
  let changed = 0;
  globalThis.fetch = (async (url: string, opts?: RequestInit) => {
    if (opts?.method !== "DELETE") return before(url, opts);
    asked.push(url);
    return fails ? Response.json({ error: "The disk is full" }, { status: 500 }) : Response.json({ ok: true });
  }) as never;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(TeamSquads, {
    slug: "roles", squads: [{ ...mine, ...squad }], loading: false, filtered: false, presets: [], usage: null, startHint: "", newRequest: 0,
    onChanged: () => { changed++; }, onError() {}, onStart() {},
  } as never)));
  const button = (words: string, inside = "") => [...document.querySelectorAll<HTMLButtonElement>(`${inside} button`)].find((b) => b.textContent!.trim().startsWith(words))!;
  const tap = (words: string, inside?: string) => act(async () => button(words, inside).click());
  const question = () => document.querySelector("[role=alertdialog]");
  return { asked, tap, question, changed: () => changed, end: () => { act(() => root.unmount()); document.body.replaceChildren(); globalThis.fetch = before; } };
}

for (const [squad, words, title, says, scope] of [
  [{}, "Delete", "Delete My review?", "this board", "board"],
  [{ source: "global" }, "Delete", "Delete My review?", "on all boards", "global"],
  [{ base: "builtin" }, "Reset", "Reset My review?", "built-in", "board"],
  [{ source: "global", base: "builtin" }, "Reset", "Reset My review?", "on all boards", "global"],
] as const) {
  test(`${words} of a squad saved ${"source" in squad ? "for all boards" : "on this board"} asks first`, async () => {
    const v = await squadsView(squad);
    await v.tap("My review");
    await v.tap(words, ".tp-foot");
    expect(v.asked).toEqual([]);
    expect(v.question()!.querySelector("h3")!.textContent).toBe(title);
    expect(v.question()!.textContent).toContain(says);
    await v.tap("Cancel", "[role=alertdialog]");
    expect([v.asked.length, !!v.question(), !!document.querySelector(".tp-foot")]).toEqual([0, false, true]);
    await v.tap(words, ".tp-foot");
    await v.tap(words, "[role=alertdialog]");
    expect(v.asked).toHaveLength(1);
    expect(v.asked[0]).toContain(scope);
    expect([v.changed(), !!v.question(), !!document.querySelector(".tp-foot")]).toEqual([1, false, false]);
    v.end();
  });
}

test("a delete that fails says why in the question and keeps the squad's window", async () => {
  const v = await squadsView({}, true);
  await v.tap("My review");
  await v.tap("Delete", ".tp-foot");
  await v.tap("Delete", "[role=alertdialog]");
  expect(v.question()!.textContent).toContain("The disk is full");
  expect(v.changed()).toBe(0);
  v.end();
});

test("the squad editor's Cancel asks only when something was typed, and says where the roles are kept", async () => {
  const v = await squadsView({});
  const label = () => document.querySelectorAll<HTMLInputElement>(".tt-edit input")[1];
  await v.tap("My review");
  await v.tap("Edit", ".tp-foot");
  expect(document.querySelector(".tt-edit")!.textContent).toContain("These roles are saved in the squad.");
  expect(document.querySelector(".tt-edit")!.textContent).not.toContain("this huddle only");
  await v.tap("Cancel", ".tt-edit");
  expect([!!v.question(), !!document.querySelector(".tt-edit")]).toEqual([false, false]);
  await v.tap("My review");
  await v.tap("Edit", ".tp-foot");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(label(), "Other words");
    label().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await v.tap("Cancel", ".tt-edit");
  expect(v.question()!.textContent).toContain("Discard changes?");
  await v.tap("Cancel", "[role=alertdialog]");
  expect(label().value).toBe("Other words");
  await v.tap("Cancel", ".tt-edit");
  await v.tap("Discard", "[role=alertdialog]");
  expect(!!document.querySelector(".tt-edit")).toBe(false);
  v.end();
});

test("roles picked for one huddle still say they last for it only", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(BotRoster, { data, draft: rosterDraft([]), setDraft() {} } as never)));
  expect(document.body.textContent).toContain("Each role lasts for this huddle only.");
  act(() => root.unmount());
});
