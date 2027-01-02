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
/** Tickets whose changes can't be read (their copy of the files is gone). */
let broken: string[] = [];
const diff = api.diff;
api.diff = ((slug: string, id: string) => broken.includes(id) ? new Promise((_, no) => answers.push(() => no(new Error("no copy")))) : diff(slug, id, false)) as never;
const huddles = { list: [], latest: null, huddle: null, loaded: true, error: null } as unknown as HuddleState;

function Strip({ id, pick, runCount, size }: { id: string; pick: "chat" | "changes"; runCount: number; size?: number }) {
  const ticket = { id, title: id, status: "review", worktree: "/w", runCount, ...(size === undefined ? {} : { changeSize: { files: size } }) } as unknown as Ticket;
  const { tabs, strip } = useDrawerTabs({ ai: "claude", children: [], familySize: 1, huddleState: huddles, linked0: { tab: null, file: null }, setTab: () => {}, slug: "b", tabPick: pick, ticket, tickets: [ticket] });
  return <>{tabs.join(" ")} {strip.changes}</>;
}
/** Opens a ticket: the strip at its first draw, and once everything answered. */
async function open(id: string, pick: "chat" | "changes" = "chat", runCount = 0, size?: number, answer = true) {
  const root = createRoot(box);
  answers = [];
  act(() => root.render(<Strip id={id} pick={pick} runCount={runCount} size={size} />));
  const first = box.textContent;
  if (answer) await act(async () => { answers.forEach((a) => a()); await Promise.resolve(); });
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

test("Changes stands there from the first open with the count the ticket carries, and the real list corrects it", async () => {
  files = { plain: 5, clean: 0 };
  expect(await open("plain", "chat", 0, 4)).toEqual(["chat changes outputs 4", "chat changes outputs usage 5"]);
  expect(await open("clean", "chat", 0, 0)).toEqual(["chat outputs 0", "chat outputs 0"]);
  // What this page saw last goes before the saved count, until the ticket has run again.
  expect((await open("plain", "chat", 0, 4))[0]).toBe("chat changes outputs usage 5");
  expect((await open("plain", "chat", 1, 7))[0]).toBe("chat changes outputs usage 7");
});

test("changes that can't be loaded leave no empty Changes tab, also when it was closed before the answer", async () => {
  files = {};
  broken = ["lost"];
  expect(await open("lost", "chat", 0, 4)).toEqual(["chat changes outputs 4", "chat outputs 0"]);
  await open("lost", "chat", 0, 4, false);
  expect(await open("lost", "chat", 0, 4)).toEqual(["chat changes outputs 4", "chat outputs 0"]);
  // The list came once, then it can't be loaded: what was seen stays, as before.
  files = { lost: 3 };
  broken = [];
  await open("lost", "chat", 0, 4);
  broken = ["lost"];
  expect((await open("lost", "chat", 0, 4))[1]).toBe("chat changes outputs usage 3");
  broken = [];
});

test("only the newest 200 tickets are kept", async () => {
  files = { first: 1 };
  await open("first");
  for (let i = 0; i < 200; i++) await open(`n${i}`);
  expect((await open("first"))[0]).toBe("chat outputs 0");
});

test("links change the file and tab of the mounted ticket, including a repeat after close", async () => {
  const { useState } = await import("react");
  const root = createRoot(box);
  const navigation = new EventTarget();
  Object.defineProperty(window, "navigation", { configurable: true, value: navigation });
  const ticket = { id: "rose", title: "Rose", status: "review" } as Ticket;
  function Drawer() {
    const [tabPick, setTab] = useState<import("../../app/keynav").DrawerTab>("outputs");
    const { tab, outputFocus, setOutputFocus } = useDrawerTabs({ ai: "claude", children: [], familySize: 1, huddleState: huddles,
      linked0: { tab: "outputs", file: null }, setTab, slug: "b", tabPick, ticket, tickets: [ticket] });
    return <button onClick={() => setOutputFocus(null)}>{tab}/{outputFocus}</button>;
  }
  const link = (query: string) => act(() => {
    const oldURL = location.href;
    history.replaceState(null, "", "#/b/rose" + query);
    window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: location.href }));
  });
  history.replaceState(null, "", "#/b/rose?tab=outputs");
  try {
    act(() => root.render(<Drawer />));
    const file = "?tab=outputs&file=mockups%2Fpink.html";
    link(file);
    expect(box.textContent).toBe("outputs/mockups/pink.html");
    link("?tab=outputs&file=blue.md");
    expect(box.textContent).toBe("outputs/blue.md");
    act(() => box.querySelector("button")!.click());
    expect(location.hash).toBe("#/b/rose?tab=outputs");
    link("?tab=outputs&file=blue.md");
    expect(location.hash).toContain("file=blue.md");
    link("");
    expect(box.textContent).toBe("outputs/blue.md");
    link("?tab=chat");
    expect(box.textContent).toBe("chat/");
    link(file);
    expect(box.textContent).toBe("outputs/mockups/pink.html");
    // Widening the window drops the phone reader entry onto an older address.
    navigation.dispatchEvent(Object.assign(new Event("navigate"), { navigationType: "traverse" }));
    link("?tab=outputs&file=older.txt");
    expect(location.hash).toBe("#/b/rose" + file);
    expect(box.textContent).toBe("outputs/mockups/pink.html");
  } finally {
    act(() => root.unmount());
    Reflect.deleteProperty(window, "navigation");
  }
});
