// Unlink on the ticket's "Part of" row: Undo only where linking again brings the ticket back exactly as it was.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} } });
// Less motion: a message that goes is gone at once.
window.matchMedia = ((q: string) => ({ matches: q.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} })) as never;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../../lib/api");
const { Toaster, undoLatest } = await import("../../components/toast");
const { PartOfField } = await import("./FamilyPanel");

const at = "2026-12-26T00:00:00.000Z";
const parent = { id: "t_a", title: "Kitchen", status: "ready", createdAt: at, updatedAt: at } as unknown as Ticket;
const other = { ...parent, id: "t_b", title: "Garden" } as Ticket;
let calls: (string | null)[] = [], errors: string[] = [], refuse = "";
let root: ReturnType<typeof createRoot>;
api.setPartOf = async (_slug, _id, to) => {
  if (refuse) throw Error(refuse);
  calls.push(to);
  return {} as Ticket;
};
beforeEach(() => { calls = []; errors = []; refuse = ""; });
afterEach(async () => {
  await act(async () => { while (undoLatest()); });
  await act(async () => root.unmount());
  document.body.replaceChildren();
});
const press = (name: string) => act(async () => { [...document.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent!.startsWith(name))!.click(); });
const show = (over: object, tickets = [parent, other]) => act(async () => {
  const ticket = { id: "t_c", title: "Tap", status: "ready", createdAt: at, updatedAt: at, ...over } as unknown as Ticket;
  root.render(<><PartOfField slug="b" ticket={ticket} tickets={[...tickets, ticket]} onOpenTicket={() => {}} onError={(m) => errors.push(m)} /><Toaster /></>);
});
const mount = (over: object, tickets?: Ticket[]) => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  return show(over, tickets);
};
const said = () => document.querySelector(".toaster")!.textContent!;

test("Unlink says so, and Undo puts the ticket back where it was", async () => {
  await mount({ partOf: "t_a" });
  await press("Unlink");
  expect(said()).toContain("Unlinked from Kitchen");
  await show({});
  await press("Undo");
  expect(calls).toEqual([null, "t_a"]);
});

test("a refused Unlink offers no Undo; a refused Undo says why", async () => {
  refuse = "It is busy.";
  await mount({ partOf: "t_a" });
  await press("Unlink");
  expect(errors).toEqual(["It is busy."]);
  expect(said()).not.toContain("Unlinked");
  refuse = "";
  await press("Unlink");
  refuse = "“Kitchen” is gone.";
  await press("Undo");
  expect(said()).toContain("“Kitchen” is gone.");
});

test("linked to another ticket meanwhile: the old Undo goes", async () => {
  await mount({ partOf: "t_a" });
  await press("Unlink");
  await show({});
  await press("Link to a ticket");
  await press("Garden");
  expect(calls).toEqual([null, "t_b"]);
  expect(undoLatest()).toBe(false);
});

for (const [what, over, tickets] of [
  ["a step of a plan", { parentId: "t_a" }],
  ["a step of a plan that is linked by hand too", { partOf: "t_a", parentId: "t_a" }],
  ["a ticket made from that ticket", { partOf: "t_a", madeFrom: "t_a" }],
  ["a task, which becomes its own work", { partOf: "t_a", tool: true }],
  ["a ticket made in that ticket's chat", { partOf: "t_a", partOfVia: "chat" }],
  ["a ticket whose main ticket was deleted", { partOf: "t_a" }, [other]],
] as [string, object, Ticket[]?][]) {
  test(`no Undo for ${what}: linking again wouldn't bring that back`, async () => {
    await mount(over, tickets);
    await press("Unlink");
    expect(calls).toEqual([null]);
    expect(undoLatest()).toBe(false);
  });
}
