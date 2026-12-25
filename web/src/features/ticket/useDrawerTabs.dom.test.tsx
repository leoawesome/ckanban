// A ticket's tab strip on a second open (happy-dom): drawn at once as it was, then corrected by the real answers.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import type { Ticket } from "../../lib/api";
import type { HuddleState } from "../huddle/huddle";

GlobalRegistrator.register({ url: "http://localhost:4000/#/b/one" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} } });
globalThis.fetch = (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../../lib/api");
const { useDrawerTabs } = await import("./useDrawerTabs");

const box = document.body.appendChild(document.createElement("div"));
let answers: (() => void)[] = [];
let files: Record<string, number> = {};
api.diff = ((_: string, id: string) => new Promise((done) => answers.push(() => done({ files: Array.from({ length: files[id] ?? 0 }, () => ({})) } as never)))) as never;
api.ticketUsage = ((_: string, id: string) => new Promise((done) => answers.push(() => done({ runs: files[id] ? [{}] : [] } as never)))) as never;
const huddles = { list: [], latest: null, huddle: null, loaded: true, error: null } as unknown as HuddleState;

function Strip({ id, pick, runCount }: { id: string; pick: "chat" | "changes"; runCount: number }) {
  const ticket = { id, title: id, status: "review", worktree: "/w", runCount } as unknown as Ticket;
  const { tabs, strip } = useDrawerTabs({ ai: "claude", children: [], familySize: 1, huddleState: huddles, linked0: { tab: null, file: null }, setTab: () => {}, slug: "b", tabPick: pick, ticket, tickets: [ticket] });
  return <>{tabs.join(" ")} {strip.changes}</>;
}
/** Opens a ticket: the strip at its first draw, and once everything answered. */
async function open(id: string, pick: "chat" | "changes" = "chat", runCount = 0) {
  const root = createRoot(box);
  answers = [];
  act(() => root.render(<Strip id={id} pick={pick} runCount={runCount} />));
  const first = box.textContent;
  await act(async () => { answers.forEach((a) => a()); await Promise.resolve(); });
  const then = box.textContent;
  act(() => root.unmount());
  return [first, then];
}

test("a second open draws the tabs as they were, each ticket its own", async () => {
  files = { one: 3 };
  expect(await open("one")).toEqual(["chat outputs 0", "chat changes outputs usage 3"]);
  expect(await open("two")).toEqual(["chat outputs 0", "chat outputs 0"]);
  expect(await open("one")).toEqual(["chat changes outputs usage 3", "chat changes outputs usage 3"]);
  expect(await open("two")).toEqual(["chat outputs 0", "chat outputs 0"]);
});

test("a tab that turns out empty leaves when the answer comes, unless it is open", async () => {
  files = { gone: 2 };
  await open("gone");
  files = {};
  expect(await open("gone", "changes")).toEqual(["chat changes outputs usage 2", "chat changes outputs 0"]);
  files = { gone: 2 };
  await open("gone");
  files = {};
  expect(await open("gone")).toEqual(["chat changes outputs usage 2", "chat outputs 0"]);
});

test("Usage stands there from the first open when the ticket has had a run", async () => {
  files = { ran: 2 };
  expect(await open("ran", "chat", 1)).toEqual(["chat outputs usage 0", "chat changes outputs usage 2"]);
  // Never ran: no tab, and none remembered.
  expect(await open("new")).toEqual(["chat outputs 0", "chat outputs 0"]);
  // Ran, but nothing was counted: the tab leaves once, and the next open knows.
  expect(await open("free", "chat", 1)).toEqual(["chat outputs usage 0", "chat outputs 0"]);
  expect(await open("free", "chat", 1)).toEqual(["chat outputs 0", "chat outputs 0"]);
  // It ran since this page last looked.
  files = { new: 1 };
  expect((await open("new", "chat", 1))[0]).toBe("chat outputs usage 0");
});

test("only the newest 200 tickets are kept", async () => {
  files = { first: 1 };
  await open("first");
  for (let i = 0; i < 200; i++) await open(`n${i}`);
  expect((await open("first"))[0]).toBe("chat outputs 0");
});
