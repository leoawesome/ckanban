// The Full Disk Access notice and settings row: on the board's Mac, on another device, once it is on, turned down, and
// on a board that isn't on a Mac.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { until } from "../../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
const original = globalThis.fetch;
afterAll(() => { globalThis.fetch = original; return GlobalRegistrator.unregister(); });
const sources: { onmessage?: (e: { data: string }) => void }[] = [];
Object.assign(globalThis, { EventSource: class { readyState = 1; constructor() { sources.push(this as never); } close() {} } });
const { createElement, Fragment } = await import("react");
const { createRoot } = await import("react-dom/client");
const { DiskAccessNotice } = await import("./DiskAccessNotice");
const { DiskAccessRow } = await import("./DiskAccessRow");

const SEEN = { supported: true, granted: false as boolean | null, notice: true, here: true };
let access: typeof SEEN;
let posts: string[];
let refuse: string | null;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const path = new URL(url, location.href).pathname;
  if (init?.method === "POST") {
    posts.push(path);
    if (refuse) return Response.json({ error: refuse }, { status: 500 });
    if (path.endsWith("/dismiss")) return Response.json(access = { ...access, notice: false });
    return Response.json({ opened: true });
  }
  return Response.json(access);
}) as unknown as typeof fetch;

let root: ReturnType<typeof createRoot>;
beforeEach(() => { access = { ...SEEN }; posts = []; refuse = null; });
afterEach(() => { root.unmount(); document.body.innerHTML = ""; });
const notice = () => document.querySelector(".access-banner");
const row = () => document.querySelector(".bset-row");
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === text);
async function show(waits: () => unknown = row) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(Fragment, null, createElement(DiskAccessNotice), createElement(DiskAccessRow)));
  await until(waits);
}
const event = (a: Partial<typeof SEEN>) => sources.at(-1)!.onmessage!({ data: JSON.stringify({ type: "disk-access.updated", access: a }) });

test("after the popup: the button opens the windows, then the steps show, and it goes once the access is on", async () => {
  await show(notice);
  expect(notice()!.textContent).toContain("including Mail and Messages");
  expect(document.querySelector(".access-steps")).toBeNull();
  button("Turn on Full Disk Access")!.click();
  await until(() => button("Open both windows again"));
  expect(posts).toEqual(["/api/disk-access/open"]);
  expect(document.querySelector(".access-steps")!.textContent).toContain("ckanban-rs");
  event({ supported: true, granted: true, notice: false });
  await until(() => document.querySelector(".access-banner.done"));
  expect(notice()!.textContent).toBe("Full Disk Access is on. The popup won't come back.");
  expect(document.querySelector(".access-open")).toBeNull();
  expect(row()!.textContent).toContain("On");
});

test("Don't show again hides the notice and leaves the row", async () => {
  await show(notice);
  button("Don't show again")!.click();
  await until(() => !notice());
  expect(posts).toEqual(["/api/disk-access/dismiss"]);
  expect(row()!.textContent).toContain("Off");
});

test("another device gets the words without a button that opens windows", async () => {
  access.here = false;
  await show(notice);
  expect(notice()!.textContent).toContain("at your Mac");
  expect([...document.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Don't show again"]);
});

test("no popup seen, or its log can't be read: the row still works, also when the access can't be told", async () => {
  Object.assign(access, { notice: false, granted: null });
  await show();
  expect(notice()).toBeNull();
  expect(row()!.textContent).toContain("Can't tell");
  refuse = "no Finder";
  button("Open Mac settings")!.click();
  await until(() => row()!.textContent!.includes("Couldn't open Mac settings: no Finder"));
});

test("back from Mac settings, the row reads the access again", async () => {
  access.notice = false;
  await show();
  expect(row()!.textContent).toContain("Off");
  access.granted = true;
  window.dispatchEvent(new Event("focus"));
  await until(() => row()!.querySelector(".access-state.on"));
});

test("the Finder window is announced before the button opens it, and only while the access isn't on", async () => {
  await show(notice);
  expect(notice()!.textContent).toContain("Finder");
  expect(row()!.textContent).toContain("Finder");
  event({ supported: true, granted: true, notice: false });
  await until(() => row()!.querySelector(".access-state.on"));
  expect(row()!.textContent).not.toContain("Finder");
});

test("nothing on a board that isn't on a Mac", async () => {
  Object.assign(access, { supported: false, granted: null, notice: false, here: false });
  await show(() => true);
  await Bun.sleep(50);
  expect(document.body.textContent).toBe("");
});
