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

for (const branch of [null, "ck/another-name"]) {
  test(`Copy ID is the first quick button (${branch ?? "no branch"})`, async () => {
    const id = branch ? "t_20261217_abcd" : "t_20261217_efgh";
    const write = navigator.clipboard.writeText;
    const { done } = open({ ticket: { id, branch, status: "backlog", runCount: 0, resumeCommand: "resume" } as Ticket });
    try {
      const items = [...document.querySelectorAll<HTMLButtonElement>('.tm-quick [role="menuitem"]')];
      const button = items[0]!;
      expect(button.textContent).toContain("Copy ID");
      expect(document.body.textContent).not.toMatch(/Work details|Claude Code chat|Resume in|rough version|last run did/);
      if (branch) {
        expect(items[1]!.textContent).toContain("Copy branch");
        await act(async () => items[1]!.click());
        expect(await navigator.clipboard.readText()).toBe(branch);
      } else {
        expect(document.body.textContent).not.toContain("Copy branch");
      }
      navigator.clipboard.writeText = async () => { throw new Error("Denied"); };
      await act(async () => button.click());
      expect(button.textContent).toContain("Copy failed");
      navigator.clipboard.writeText = write;
      await act(async () => button.click());
      expect(await navigator.clipboard.readText()).toBe(id);
      expect(button.textContent).toContain("Copied");
    } finally {
      navigator.clipboard.writeText = write;
      done();
    }
  });
}

test("grouped cards in order, none of the removed rows, and the done check is a switch", () => {
  let skips = 0;
  const { done } = open({
    ticket: { id: "t_1", branch: "ck/x", status: "backlog", session: "s", skipDoneCheck: true, runCount: 1 } as unknown as Ticket,
    runSettings: { value: "Opus · high", onOpen: noop, pause: noop }, doneCheck: () => skips++, onContext: noop,
    onHuddle: noop, onCarry: noop, onInvite: noop, onMoveToBoard: noop,
  });
  try {
    const menu = document.querySelector(".ticket-menu")!;
    expect([...menu.querySelectorAll(".tm-quick [role=menuitem]")].map((b) => b.textContent)).toEqual(["Copy ID", "Copy branch", "Context"]);
    expect([...menu.querySelectorAll(".tm-head")].map((h) => h.textContent)).toEqual(["How your teammate works", "Get help"]);
    const groups = [...menu.querySelectorAll(".tm-group")].map((g) => [...g.querySelectorAll(".menu-label")].map((l) => l.firstChild!.textContent));
    expect(groups).toEqual([
      ["Teammate and model", "Skip the done check", "Pause"],
      ["Call a meeting", "Let someone else carry on", "Invite a guest", "Try another direction"],
      ["Move to another board…", "Delete ticket…"],
    ]);
    expect([...menu.querySelectorAll(".tm-chip")].map((c) => c.textContent)).toEqual(["Opus", "high"]);
    expect(menu.textContent).not.toMatch(/Browsers|Ultracode|Spending cap|Pin to top|Unpin|Report a bug/);
    const sw = menu.querySelector<HTMLButtonElement>("[role=menuitemcheckbox]")!;
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(sw.querySelector(".tm-switch.on")).not.toBeNull();
    act(() => sw.click());
    expect(skips).toBe(1);
    // The switch flips in place: the menu stays open.
    expect(document.querySelector(".ticket-menu")).not.toBeNull();
  } finally {
    done();
  }
});

test("empty groups are hidden and the ticket card keeps only Delete", () => {
  const { done } = open({ ticket: { id: "t_2", status: "planning", runCount: 0 } as unknown as Ticket });
  try {
    const menu = document.querySelector(".ticket-menu")!;
    expect(menu.querySelectorAll(".tm-head").length).toBe(0);
    expect(menu.querySelectorAll(".tm-group").length).toBe(1);
    expect(menu.querySelector(".tm-group")!.textContent).toBe("Delete ticket…");
  } finally {
    done();
  }
});

test("arrow keys move through quick buttons and rows, wrapping round", () => {
  const { done } = open({ ticket: { id: "t_3", status: "planning", runCount: 0 } as unknown as Ticket, onHuddle: noop });
  try {
    const menu = document.querySelector<HTMLElement>(".ticket-menu")!;
    const items = [...menu.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
    items[0]!.focus();
    act(() => { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(document.activeElement).toBe(items[1]!);
    act(() => { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
    act(() => { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
    expect(document.activeElement).toBe(items[items.length - 1]!);
  } finally {
    done();
  }
});

test("Tracking only is a switch in the This ticket group", () => {
  let flips = 0;
  const { done } = open({ ticket: { id: "t_2", status: "review", runCount: 1, tracking: { on: true, since: "2026-12-22T00:00:00.000Z" } } as unknown as Ticket, tracking: () => flips++ });
  try {
    const menu = document.querySelector(".ticket-menu")!;
    const groups = [...menu.querySelectorAll(".tm-group")];
    const mine = groups[groups.length - 1]!;
    expect([...menu.querySelectorAll(".tm-head")].pop()!.textContent).toBe("This ticket");
    const sw = mine.querySelector<HTMLButtonElement>("[role=menuitemcheckbox]")!;
    expect(sw.textContent).toContain("Tracking only");
    expect(sw.textContent).toContain("Moves to Tracking and never asks for you. Follow-ups still come.");
    expect(sw.getAttribute("aria-checked")).toBe("true");
    expect(sw.querySelector(".tm-switch.on")).not.toBeNull();
    act(() => sw.click());
    expect(flips).toBe(1);
  } finally {
    done();
  }
});
