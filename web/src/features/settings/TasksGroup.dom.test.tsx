// Who does tasks: one closed row while every kind follows the ticket, the list at once when one kind differs, and no
// folding under the user's hands.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import type { TaskModels } from "../../lib/models";
import type { BoardForm } from "./useBoardForm";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} }, IS_REACT_ACT_ENVIRONMENT: true });
globalThis.fetch = (async () => Response.json({}, { status: 503 })) as unknown as typeof fetch;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TasksGroup } = await import("./TasksGroup");

const mate = { name: "claude", aiOf: "claude", runsOn: { ai: "claude", model: "opus", modelLabel: "Opus 5.6", effort: "medium" }, canWork: true };
let root: ReturnType<typeof createRoot> | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });
async function show(tasks: TaskModels, shared?: TaskModels, team: object = { list: { default: "claude", teammates: [mate] }, failed: false }) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  const f = { model: "", effort: "", aiDefaults: {}, claude: null, tasks, tasksDefault: !Object.keys(tasks).length, resetTasks() {} } as unknown as BoardForm;
  await act(async () => root!.render(h(TasksGroup, { f, team: { load: async () => {}, ...team } as any, list: null, inUse: [], defaults: shared && { taskModels: shared } })));
}
const fold = () => document.querySelector<HTMLButtonElement>(".bset-tw-fold");
const rows = () => document.querySelectorAll(".bset-tw-row").length;
const text = () => document.body.textContent!;
const higher = { model: "", effort: "", effortStep: 1 } as const;

test("every kind follows the ticket: one closed row that opens to the list", async () => {
  // An older row with only a model says nothing.
  await show({}, { review: { model: "opus", effort: "high" } });
  expect(fold()!.textContent).toBe("All tasks follow the ticketnow @claude for new tickets · Opus 5.6 · medium");
  expect(fold()!.getAttribute("aria-expanded")).toBe("false");
  expect(rows()).toBe(0);
  for (const inside of ["Use all-boards settings", "Tap a task to change it", "Want a different model"]) expect(text()).not.toContain(inside);
  await act(async () => fold()!.click());
  expect(rows()).toBe(9);
  for (const inside of ["Use all-boards settings", "Tap a task to change it", "Want a different model"]) expect(text()).toContain(inside);
  await act(async () => fold()!.click());
  expect(rows()).toBe(0);
});

test("a kind that differs, here or for all boards, or an old choice that needs repair shows the list at once", async () => {
  for (const [own, shared] of [[{ build: higher }], [{}, { build: higher }], [{ test: { model: "", effort: "", provider: "codex" } }], [{ fix: { model: "", effort: "", teammate: "gone" } }]] as [TaskModels, TaskModels?][]) {
    await show(own, shared);
    expect([rows(), fold()]).toEqual([9, null]);
    await act(async () => root!.unmount());
    root = null;
  }
});

test("the list doesn't fold when an edit takes the last choice away", async () => {
  await show({ build: higher });
  await show({});
  expect(rows()).toBe(9);
  expect(fold()!.getAttribute("aria-expanded")).toBe("true");
});

test("teammates that couldn't be read: Try again shows with the row closed", async () => {
  await show({}, undefined, { list: null, failed: true });
  expect(rows()).toBe(0);
  expect(text()).toContain("Try again");
  expect(text()).not.toContain("Loading");
});
