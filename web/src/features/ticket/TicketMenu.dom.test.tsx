import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TicketMenu } = await import("./TicketMenu");
import type { Ticket } from "../../lib/api";

const noop = () => {};
function open(props: Record<string, unknown>) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(createElement(TicketMenu, { working: false, live: false, onBranch: noop, onCheckPr: noop, onDelete: noop, ...props } as any)));
  act(() => host.querySelector("button")!.click());
  return { host, done: () => { act(() => root.unmount()); host.remove(); } };
}

/** The rows by group: what stands between the thin lines. */
const groups = () => [...document.querySelector(".ticket-menu")!.children].reduce<string[][]>((all, el) => {
  if (el.classList.contains("menu-sep")) all.push([]);
  else all[all.length - 1]!.push(el.querySelector(".menu-label")!.textContent!);
  return all;
}, [[]]);
const row = (name: string) => [...document.querySelectorAll<HTMLButtonElement>(".ticket-menu .menu-item")].find((b) => b.querySelector(".menu-label")!.textContent === name)!;
const press = (key: string) => act(() => { document.querySelector(".ticket-menu")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });

for (const branch of [null, "ck/another-name"]) {
  test(`Copy ID and Copy branch (${branch ?? "no branch"})`, async () => {
    const id = branch ? "t_20261217_abcd" : "t_20261217_efgh";
    const write = navigator.clipboard.writeText;
    const { done } = open({ ticket: { id, branch, status: "backlog", runCount: 0, resumeCommand: "resume" } as Ticket });
    try {
      const button = row("Copy ID");
      if (branch) {
        await act(async () => row("Copy branch").click());
        expect(await navigator.clipboard.readText()).toBe(branch);
      } else {
        expect(row("Copy branch")).toBeUndefined();
      }
      navigator.clipboard.writeText = async () => { throw new Error("Denied"); };
      await act(async () => button.click());
      expect(button.textContent).toBe("Copy failed");
      navigator.clipboard.writeText = write;
      await act(async () => button.click());
      expect(await navigator.clipboard.readText()).toBe(id);
      expect(button.textContent).toBe("Copied");
    } finally {
      navigator.clipboard.writeText = write;
      done();
    }
  });
}

// Every action the menu can hold, in order, each one run by its own click.
test("one plain list: every action in its place, one row shape, and each does its own thing", () => {
  const ran: string[] = [];
  const on = (name: string) => () => { ran.push(name); };
  const props = {
    ticket: { id: "t_1", branch: "ck/x", status: "backlog", session: "s", skipDoneCheck: true, runCount: 1 } as unknown as Ticket,
    pin: { on: false, toggle: on("Pin to top") }, nav: { next: on("Next ticket"), prev: on("Previous ticket") },
    runSettings: { value: "Opus · high", onOpen: on("Teammate and model"), pause: on("Pause") }, doneCheck: on("Skip the done check"),
    onHuddle: on("Call a meeting"), onInvite: on("Invite a guest"), onCarry: on("Let someone else carry on"), onBranch: on("Try another direction"),
    tracking: on("Tracking only"), onMoveToBoard: on("Move to another board…"), onContext: on("Context"), onDelete: on("Delete ticket…"),
  };
  const all = [
    ["Pin to top", "Next ticket", "Previous ticket"],
    ["Teammate and model", "Skip the done check", "Pause", "Call a meeting", "Invite a guest", "Let someone else carry on", "Try another direction"],
    ["Tracking only", "Move to another board…", "Context", "Copy ID", "Copy branch"],
    ["Delete ticket…"],
  ];
  let menu = open(props);
  expect(groups()).toEqual(all);
  for (const item of document.querySelectorAll(".ticket-menu .menu-item")) {
    expect(item.children[0]!.className).toBe("menu-icon");
    expect(item.children[1]!.className).toBe("menu-label");
    expect(item.querySelector("small")).toBeNull();
  }
  expect([...document.querySelectorAll(".ticket-menu .danger")].map((b) => b.textContent)).toEqual(["Delete ticket…"]);
  expect([...document.querySelectorAll(".ticket-menu kbd")].map((k) => k.textContent)).toEqual(["P", "J", "K"]);
  expect(row("Teammate and model").querySelector(".menu-value")!.textContent).toBe("Opus · high");
  menu.done();
  for (const name of all.flat().filter((n) => !n.startsWith("Copy"))) {
    ran.length = 0;
    menu = open(props);
    act(() => row(name).click());
    expect(ran).toEqual([name]);
    // A switch flips in place; anything else closes the menu.
    expect(!!document.querySelector(".ticket-menu")).toBe(name === "Skip the done check" || name === "Tracking only");
    menu.done();
  }
});

test("rows that show only sometimes: the PR check, an open meeting, Unpin", () => {
  let checked = 0;
  const { done } = open({ ticket: { id: "t_1", status: "review", prUrl: "https://example.com/1", runCount: 1 } as unknown as Ticket,
    onCheckPr: () => checked++, onHuddle: noop, meetingOpen: true, pin: { on: true, toggle: noop } });
  try {
    expect(groups()).toEqual([["Unpin"], ["Look in on meeting"], ["Check PR status now", "Copy ID"], ["Delete ticket…"]]);
    act(() => row("Check PR status now").click());
    expect(checked).toBe(1);
  } finally {
    done();
  }
});

test("a group with no rows takes its line along", () => {
  const { done } = open({ ticket: { id: "t_2", status: "planning", runCount: 0 } as unknown as Ticket });
  try {
    expect(groups()).toEqual([["Copy ID"], ["Delete ticket…"]]);
  } finally {
    done();
  }
});

test("a row that can't be picked now stays, greyed, says why and does nothing", () => {
  let ran = 0;
  const run = () => ran++;
  const { done } = open({ ticket: { id: "t_3", status: "backlog", session: "s", runCount: 1 } as unknown as Ticket, working: true,
    nav: { prev: run }, runSettings: { value: "Opus", onOpen: noop, carryLocked: true }, onCarry: run, onBranch: run, onMoveToBoard: run });
  try {
    for (const [name, why] of [["Next ticket", "No ticket after this one in its column"], ["Let someone else carry on", "Wait until your teammate is done"],
      ["Try another direction", "Wait until your teammate is done"], ["Move to another board…", "Wait until your teammate is done"]]) {
      expect([name, row(name!).getAttribute("aria-disabled"), row(name!).title]).toEqual([name!, "true", why!]);
      act(() => row(name!).click());
    }
    press("j");
    expect(ran).toBe(0);
    expect(row("Previous ticket").getAttribute("aria-disabled")).toBeNull();
    press("k");
    expect(ran).toBe(1);
    expect(document.querySelector(".ticket-menu")).toBeNull();
  } finally {
    done();
  }
});

test("arrow keys move through the rows, wrapping round", () => {
  const { done } = open({ ticket: { id: "t_3", status: "planning", runCount: 0 } as unknown as Ticket, onHuddle: noop });
  try {
    const items = [...document.querySelectorAll<HTMLButtonElement>(".ticket-menu [role=menuitem]")];
    items[0]!.focus();
    press("ArrowDown");
    expect(document.activeElement).toBe(items[1]!);
    press("ArrowUp");
    press("ArrowUp");
    expect(document.activeElement).toBe(items[items.length - 1]!);
  } finally {
    done();
  }
});

test("the two switches show and say their state, with what they do as the tooltip", () => {
  const { done } = open({ ticket: { id: "t_2", status: "review", runCount: 1, tracking: { on: true, since: "2026-12-22T00:00:00.000Z" } } as unknown as Ticket, tracking: noop, doneCheck: noop });
  try {
    for (const [name, on] of [["Tracking only", true], ["Skip the done check", false]] as const) {
      expect(row(name).getAttribute("role")).toBe("menuitemcheckbox");
      expect(row(name).getAttribute("aria-checked")).toBe(String(on));
      expect(!!row(name).querySelector(".tm-switch.on")).toBe(on);
    }
    expect(row("Tracking only").title).toBe("Moves to Tracking and never asks for you, until you turn it off. Follow-ups still come.");
  } finally {
    done();
  }
});
