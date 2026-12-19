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
