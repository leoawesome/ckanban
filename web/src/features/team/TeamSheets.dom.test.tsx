// The delete window (happy-dom): when the new default picked in the step before was deleted meanwhile, the refusal's
// fresh hand-over puts another one in its place, the window names that one, and the next try goes through.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 1280, height: 800 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
(globalThis as { EventSource?: unknown }).EventSource = class { onmessage = null; onerror = null; onopen = null; addEventListener() {} close() {} };

const handover = (takers: string[]) => ({
  name: "otter", label: "Otter", scope: "global", reset: false, canDelete: true, why: null,
  default: { everywhere: true, boards: [], suggested: takers[0], takers },
  jobs: [{ key: "small", kind: "small", title: "Small jobs", board: null, boardName: null, suggested: takers[0], takers }],
  desks: [], leaves: { meetings: [], visits: [] }, squads: [],
  people: takers.map((name) => ({ name, label: name, face: null, ai: "claude", canWork: true, restsTill: null, why: null, outsideJobs: null })),
});
let there = ["bear", "fox"];
const sent: { default?: string; takers: Record<string, string> }[] = [];
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const u = String(url);
  if (u.endsWith("/handover")) return json(handover(there));
  if (u.endsWith("/otter/delete")) {
    const b = JSON.parse(String(init!.body));
    sent.push(b);
    if (!there.includes(b.default)) return json({ error: `@${b.default} can't be the new default: there is no such teammate on this board.`, missing: ["default"], handover: handover(there) }, 409);
    return json({ deleted: { id: "d1" } });
  }
  return json([]);
}) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { DeleteSheet } = await import("./TeamSheets");

let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  document.body.innerHTML = "";
});
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5)); });

test("the picked new default is gone by now: the window goes on with one who is there and says who", async () => {
  const done: unknown[] = [];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root!.render(createElement(DeleteSheet, { slug: "b", name: "otter", learned: 0, firstDefault: "fox", onDone: (d) => done.push(d), onClose: () => {} })); });
  await settle();
  const words = () => document.querySelector(".tp-sub")!.textContent;
  const go = async () => { await act(async () => { document.querySelector<HTMLElement>(".btn.danger")!.click(); }); await settle(); };
  expect(words()).toContain("Everything goes to @fox");
  there = ["bear"];
  await go();
  expect(document.body.textContent).toContain("@fox can't be the new default");
  expect(words()).toBe("@bear is the new default. Everything goes to @bear unless you pick someone else. ");
  await go();
  expect(sent).toEqual([{ takers: { small: "fox" }, default: "fox" }, { takers: { small: "bear" }, default: "bear" }]);
  expect(done).toEqual([{ id: "d1", name: "otter" }]);
});
