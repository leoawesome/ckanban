// The question before Undo says that another ticket's changes may go too, and a run that can't be undone has no stray dot.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import type { RunUndo } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { RunUndoCard } = await import("./RunUndoCard");

const WARNING = "this list may include its changes";
const run = (more: object) => ({ id: "r1", run: 1, state: "ready", durationMs: 60_000, endedAt: "2026-12-26T06:00:00.000Z", count: 1, files: [{ path: "a.txt", change: "changed" }], ...more }) as unknown as RunUndo;
let root: ReturnType<typeof createRoot>;
const draw = (more: object) => act(async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(RunUndoCard, { slug: "b", ticketId: "t1", run: run(more), onChange() {} }));
});
const ask = () => act(async () => { document.querySelector<HTMLButtonElement>(".run-card-btn")!.click(); });
const question = () => document.querySelector(".run-card-form")!;
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

test("Undo's question warns when another ticket worked in the folder at the same time", async () => {
  await draw({ overlapped: true });
  await ask();
  expect(question().querySelector(".run-card-note.warn")!.textContent).toContain(WARNING);
});

for (const [name, more] of [
  ["a run alone in the folder", {}],
  ["Redo", { overlapped: true, state: "undone" }],
  ["a task's work, whose list has only its own files", { overlapped: true, task: { id: "t2", title: "Shelf" } }],
] as const) {
  test(`no warning in the question for ${name}`, async () => {
    await draw(more);
    await ask();
    expect(question().querySelector(".run-card-note")).toBeNull();
  });
}

test("a run that can't be undone says why, without a stray dot", async () => {
  await draw({ state: "unavailable", why: "The folder is too big." });
  expect([...document.querySelector(".run-card")!.children].map((c) => c.textContent)).toEqual(["Run finished", "The folder is too big."]);
  expect(document.querySelector(".run-card")!.textContent).not.toContain("·");
});

test("a run too old to undo still says that its list may have another ticket's files", async () => {
  await draw({ state: "expired", overlapped: true });
  expect(document.querySelector(".run-card-note.warn")?.textContent).toContain(WARNING);
  expect(document.querySelector(".run-card")!.textContent).toContain("Too old to undo");
  expect(document.querySelector(".run-card-btn")).toBeNull();
});

test("a run too old to undo that was alone in the folder has no warning", async () => {
  await draw({ state: "expired" });
  expect(document.querySelector(".run-card-note")).toBeNull();
});
