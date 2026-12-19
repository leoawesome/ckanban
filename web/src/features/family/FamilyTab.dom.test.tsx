import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import type { Profile, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/b/root?tab=family" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} } });
globalThis.fetch = (async () => new Response("{}", { status: 503 })) as typeof fetch;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../../lib/api");
const { FamilyTab } = await import("./FamilyTab");
api.familyView = async () => [];

test("Back to Tasks restores Done, the second page and row focus only on the original entry", async () => {
  const panel = document.createElement("div");
  panel.className = "panel-tasks";
  document.body.append(panel);
  const root = createRoot(panel);
  const ticket = { id: "root", title: "Project", status: "ready" } as Ticket;
  const tickets = [ticket, ...Array.from({ length: 60 }, (_, i) => ({
    id: String(i), title: "Finished " + i, status: "done", partOf: "root", createdAt: i,
  } as unknown as Ticket))];
  tickets.push({ id: "nested", title: "Nested", status: "done", partOf: "0",
    runPlan: { items: [{ text: "Reviewed", state: "done" }] } } as Ticket);
  const render = async (key: number) => act(async () => {
    root.render(<FamilyTab key={key} slug="b" profile={{ slug: "b" } as Profile} ticket={ticket} tickets={tickets}
      planTasks={[]} onError={() => {}} onAddMore={() => {}} onOpenTicket={() => history.pushState(null, "", "#/b/child")} />);
  });
  const click = (selector: string) => act(() => panel.querySelector<HTMLButtonElement>(selector)!.click());
  history.replaceState({ ckDepth: 1 }, "");
  await render(1);
  click(".ft-done-fold");
  click(".show-more-row");
  click("button.ft-chev");
  click(".ft-plan-btn");
  const last = panel.querySelector<HTMLButtonElement>('[title="Nested"]')!;
  act(() => last.click());
  click(".ft-peek-btns button");
  history.back();
  await render(2);
  expect(history.state.ckDepth).toBe(1);
  expect(panel.querySelector(".ft-done-fold")?.getAttribute("aria-expanded")).toBe("true");
  expect(panel.querySelectorAll(".ft-open")).toHaveLength(62);
  expect(panel.querySelector(".ft-plan-list")).toBeTruthy();
  expect(document.activeElement?.getAttribute("title")).toBe(last.title);
  history.forward();
  expect(location.hash).toBe("#/b/child");
  history.back();
  let finish!: () => void;
  api.familyView = () => new Promise(resolve => { finish = () => resolve([]); });
  await render(3);
  const fold = panel.querySelector<HTMLButtonElement>(".ft-done-fold")!;
  fold.focus();
  fold.dispatchEvent(new Event("wheel", { bubbles: true }));
  await act(async () => finish());
  expect(document.activeElement).toBe(fold);

  api.familyView = async () => [];
  tickets.splice(tickets.findIndex(t => t.title === last.title), 1);
  await render(4);
  expect(document.activeElement?.getAttribute("title")).toBe("Finished 0");
  history.pushState(history.state, "", "#/other/root?tab=family");
  await render(5);
  expect(panel.querySelector(".ft-done-fold")?.getAttribute("aria-expanded")).toBe("false");
  history.pushState(null, "", "#/b/root?tab=family");
  await render(6);
  expect(panel.querySelector(".ft-done-fold")?.getAttribute("aria-expanded")).toBe("false");
  act(() => root.unmount());
});

for (const scenario of ["loading", "late success", "late error", "ABA", "board", "ticket", "leave", "retry"]) {
  test("task report: " + scenario, async () => {
    const panel = document.createElement("div");
    document.body.append(panel);
    const root = createRoot(panel);
    const errors: string[] = [];
    const replies: Array<(body?: string) => void> = [];
    const original = api.outputText;
    api.outputText = () => new Promise((resolve, reject) => {
      replies.push(body => body ? resolve(body) : reject(new Error("404 Not Found")));
    });
    api.familyView = async () => ["Amber", "Blue"].map(id => ({
      id, report: true, depth: 1, parent: "root", model: null, effort: null, costUsd: 0,
      needsYou: false, summary: null, finishedAt: null,
    }));
    const render = (slug = "b", id = "root") => act(async () => {
      const ticket = { id, title: "Project", status: "ready" } as Ticket;
      const tickets = [ticket, ...["Amber", "Blue"].map(title =>
        ({ id: title, title, status: "ready", partOf: id } as Ticket))];
      root.render(<FamilyTab slug={slug} profile={{ slug } as Profile} ticket={ticket} tickets={tickets}
        planTasks={[]} onError={msg => errors.push(msg)} onOpenTicket={() => {}} onAddMore={() => {}} />);
    });
    const click = (button: HTMLButtonElement) => act(() => button.click());
    const press = (label: string) => click(Array.from(panel.querySelectorAll("button")).find(b => b.textContent === label)!);
    const open = (name: string) => {
      click(panel.querySelector<HTMLButtonElement>(`.ft-open[title="${name}"]`)!);
      press("Read report");
    };
    const dialog = () => panel.querySelector(".modal");
    try {
      await render();
      open("Amber");
      if (scenario === "loading") {
        expect(dialog()?.textContent).toContain("Report: Amber");
        expect(dialog()?.querySelector('[role=status]')?.textContent).toContain("Loading");
        click(dialog()!.querySelector<HTMLButtonElement>('[aria-label=Close]')!);
        await act(async () => replies[0]("late"));
        expect(dialog()?.textContent).toBeUndefined();
      } else if (scenario === "retry") {
        await act(async () => replies[0]());
        expect(dialog()?.querySelector('[role=alert]')).toBeTruthy();
        press("Retry");
        expect(dialog()?.querySelector('[role=alert]')).toBeNull();
        await act(async () => replies[1]("**Recovered**"));
        expect(dialog()?.querySelector("strong")?.textContent).toBe("Recovered");
      } else if (scenario === "board" || scenario === "ticket" || scenario === "leave") {
        if (scenario === "leave") act(() => root.render(null));
        else await render(scenario === "board" ? "other" : "b", scenario === "ticket" ? "other" : "root");
        await render();
        await act(async () => replies[0](scenario === "leave" ? undefined : "old"));
        expect(dialog()?.textContent).toBeUndefined();
      } else {
        // Simulate selection changes even while the first request is pending.
        open("Blue");
        if (scenario === "ABA") open("Amber");
        await act(async () => replies.at(-1)!("**Current**"));
        await act(async () => replies[0](scenario === "late error" ? undefined : "old"));
        expect(dialog()?.textContent).toContain(scenario === "ABA" ? "Report: Amber" : "Report: Blue");
        expect(dialog()?.querySelector("strong")?.textContent).toBe("Current");
      }
      expect(errors).toEqual([]);
    } finally {
      act(() => root.unmount());
      panel.remove();
      api.outputText = original;
      api.familyView = async () => [];
    }
  });
}

for (const phone of [false, true]) {
  test(phone ? "phone preview owns focus and a Back step" : "desktop preview follows its trigger and closes back to it", async () => {
    const panel = document.createElement("div");
    document.body.append(panel);
    const root = createRoot(panel);
    const ticket = { id: "root", title: "Project", status: "ready" } as Ticket;
    const tickets = [ticket, ...["Amber", "Blue"].map(title =>
      ({ id: title, title, status: "ready", partOf: ticket.id } as Ticket))];
    history.replaceState({ ckDepth: 1 }, "", "#/b/root?tab=family");
    const width = window.innerWidth;
    window.happyDOM.setInnerWidth(phone ? 390 : 1280);
    try {
      await act(async () => root.render(<FamilyTab slug="b" profile={{ slug: "b" } as Profile} ticket={ticket}
        tickets={tickets} planTasks={[]} onError={() => {}} onOpenTicket={() => {}} onAddMore={() => {}} />));
      const row = panel.querySelector<HTMLButtonElement>('.ft-open[title="Amber"]')!;
      row.focus();
      await act(async () => row.click());
      const preview = panel.querySelector(".ft-peek")!;
      if (phone) {
        expect(preview.closest('[aria-modal="true"]')?.contains(document.activeElement)).toBe(true);
        expect(history.state.ckDepth).toBe(2);
        const reverse = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
        document.activeElement!.dispatchEvent(reverse);
        expect(reverse.defaultPrevented).toBe(true);
        expect(document.activeElement?.textContent).toBe("Open ticket");
      } else {
        expect(row.nextElementSibling === preview).toBe(true);
        expect(row.getAttribute("aria-controls")).toBe(preview.id);
        expect(history.state.ckDepth).toBe(1);
      }
      const close = panel.querySelector<HTMLButtonElement>(".ft-peek-close, .modal-head button")!;
      close.focus();
      await act(async () => close.click());
      expect(document.activeElement === row).toBe(true);
      expect(panel.querySelector(".ft-peek")).toBeNull();
    } finally {
      act(() => root.unmount());
      panel.remove();
      window.happyDOM.setInnerWidth(width);
    }
  });
}
