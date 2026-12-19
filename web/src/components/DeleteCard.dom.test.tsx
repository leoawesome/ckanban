import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import type { Ticket } from "../lib/api";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../lib/api");
const { DeleteCard } = await import("./DeleteCard");
const waiting = spyOn(api, "waitingJobs").mockResolvedValue([]);
const remove = spyOn(api, "deleteTicket").mockResolvedValue(undefined);
const ticket = { id: "open", title: "Current ticket", status: "review" } as Ticket;
const other = { ...ticket, id: "other", title: "Another ticket" };
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;

const closed = mock(() => {});
const error = mock((_message: string) => {});

async function show(ids: string[], current = ticket, tickets = [other]) {
  root = createRoot(host);
  await act(async () => root.render(
    <DeleteCard slug="demo" ticket={current} tickets={tickets} uuid="proposal" ids={ids} reason=""
      onDeleted={closed} onError={error} />
  ));
}

afterEach(() => {
  act(() => root.unmount());
  localStorage.clear();
  closed.mockClear();
  error.mockClear();
  waiting.mockClear();
  remove.mockClear();
});
afterAll(async () => {
  waiting.mockRestore();
  remove.mockRestore();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  await GlobalRegistrator.unregister();
});

test("cancelling deletion of the open ticket keeps it even after reopening", async () => {
  await show(["open"]);
  expect(host.textContent).toContain(ticket.title);
  expect(remove).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>("button:not(.danger)")!.click());
  act(() => root.unmount());
  await show(["open"]);
  expect(host.textContent).toContain("Kept.");
  expect(host.querySelector("button")).toBeNull();
  expect(closed).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

test("only confirmation deletes both requested tickets and skips missing IDs", async () => {
  await show(["open", "missing", "other"]);
  expect(waiting).toHaveBeenCalledWith("demo", ["other", "open"]);
  expect(host.textContent).toContain("missing · not on this board, skipped");
  expect(remove).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>("button.danger")!.click());
  expect(remove.mock.calls.map(([, id]) => id)).toEqual(["other", "open"]);
});

const main = { ...ticket, main: true, familyCard: { tools: 2, running: ["child"] } } as Ticket;
const child = { ...ticket, id: "child", tool: true, partOf: main.id, title: "Task" };

test("a main ticket warns about all tasks and active work before cancel", async () => {
  await show(["open", "child"], main, [main, child]);
  expect(host.textContent).toContain("2 tasks");
  expect(host.textContent).toContain("isn't merged");
  expect(host.textContent).toContain("stopped");
  await act(async () => host.querySelector<HTMLButtonElement>("button:not(.danger)")!.click());
  expect(remove).not.toHaveBeenCalled();
  expect(closed).not.toHaveBeenCalled();
});

test("a main deletes its tasks once, last even when the chat belongs to a task", async () => {
  await show(["child", "open", "other"], child, [child, main, other]);
  await act(async () => host.querySelector<HTMLButtonElement>("button.danger")!.click());
  expect(remove.mock.calls.map(([, id]) => id)).toEqual(["other", "open"]);
  expect(closed).toHaveBeenCalledTimes(1);
});

test("a failed delete stays visible and leaves the chat open", async () => {
  await show(["open", "other"]);
  remove.mockRejectedValueOnce(new Error("Merge running"));
  await act(async () => host.querySelector<HTMLButtonElement>("button.danger")!.click());
  expect(remove.mock.calls.map(([, id]) => id)).toEqual(["other"]);
  expect(host.textContent).toContain("Merge running");
  expect(closed).not.toHaveBeenCalled();
});

test("a linked ticket needs its own delete and a later failure reports partial success", async () => {
  const linked = { ...other, partOf: main.id };
  await show(["open", "child", "other"], main, [main, child, linked]);
  remove.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Merge running"));
  await act(async () => host.querySelector<HTMLButtonElement>("button.danger")!.click());
  expect(remove.mock.calls.map(([, id]) => id)).toEqual(["other", "open"]);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Merge running Deleted other.");
  expect(closed).not.toHaveBeenCalled();
});
