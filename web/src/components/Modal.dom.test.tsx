// A tapped alert and an open window: the window closes, unless it holds words that aren't saved.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { settled } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
const { useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { openAlert } = await import("../features/helper/push");
const { Modal, useFormDirty } = await import("./Modal");

let root: ReturnType<typeof createRoot>;
const windows = () => [...document.querySelectorAll(".modal")].map((m) => m.getAttribute("aria-label") ?? m.querySelector("h3")!.textContent);
const show = async (el: React.ReactNode, width = 1280) => {
  window.happyDOM.setInnerWidth(width);
  root.render(el);
  await settled(20);
};
const tap = async () => { openAlert("#/east/t_ask"); await settled(20); };
const type = async (selector: string, words: string) => {
  const el = document.querySelector<HTMLInputElement>(selector)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, words);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await settled(20);
};
function Win({ title = "Under", children, ...rest }: Partial<Parameters<typeof Modal>[0]>) {
  const [open, setOpen] = useState(true);
  return open && <Modal title={title} {...rest} onClose={() => setOpen(false)}>{children}</Modal>;
}
function Field({ type: kind, saved }: { type?: string; saved?: string }) {
  const [v, set] = useState("");
  return <input className="f" type={kind} value={v} data-saved={saved} onChange={(e) => set(e.target.value)} />;
}
const Dirty = () => { useFormDirty(true); return null; };
beforeEach(() => {
  history.replaceState(null, "", "#/east");
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; });

test("a window closes at once and the alert's page opens; the keyboard goes back to what was under it", async () => {
  await show(<button id="b">Open</button>);
  document.getElementById("b")!.focus();
  await show(<><button id="b">Open</button><Win>Settings</Win></>);
  expect(windows()).toEqual(["Under"]);
  await tap();
  expect(windows()).toEqual([]);
  expect(location.hash).toBe("#/east/t_ask");
  expect(document.activeElement?.id).toBe("b");
});

test("a window over another: both close", async () => {
  await show(<Win>Settings<Win title="Over">Pick</Win></Win>);
  await tap();
  expect(windows()).toEqual([]);
});

for (const [what, inside] of [["a guard", <Win guard>x</Win>], ["an edited form", <Win><Dirty /></Win>]] as const) {
  test(`${what} keeps the window, without a question`, async () => {
    await show(inside);
    await tap();
    expect(windows()).toEqual(["Under"]);
    expect(document.querySelector(".confirm, [role=alertdialog]")).toBeNull();
    expect(location.hash).toBe("#/east/t_ask");
  });
}

test("unsaved words in the window on top keep the one it stands in, too", async () => {
  await show(<Win>Settings<Win title="Over" guard>Words</Win></Win>);
  await tap();
  expect(windows()).toEqual(["Under", "Over"]);
});

test("words typed in a window that has no guard keep it; emptied, saved or searched ones don't", async () => {
  await show(<Win><Field /></Win>);
  await type(".f", "Never wake me");
  await tap();
  expect(windows()).toEqual(["Under"]);
  await type(".f", "");
  await tap();
  expect(windows()).toEqual([]);
  await show(<Win key="saved"><Field saved="Work" /></Win>);
  await type(".f", "Work");
  await tap();
  expect(windows()).toEqual([]);
  await show(<Win key="search"><Field type="search" /></Win>);
  await type(".f", "cake");
  await tap();
  expect(windows()).toEqual([]);
});

test("a window that answers to alerts itself is left to do so", async () => {
  await show(<Win ownAlert>Since you left</Win>);
  await tap();
  expect(windows()).toEqual(["Under"]);
});

for (const width of [390, 1280]) {
  test(`${width}: a message's alert closes the window over the page, and one with unsaved words stays with them`, async () => {
    await show(<Win>Notifications<Win title="Over">Pick</Win></Win>, width);
    openAlert("#/~messages/m_1");
    await settled(60);
    expect(windows()).toEqual([]);
    expect(location.hash).toBe("#/~messages/m_1");
    history.back();
    await settled(60);
    expect(location.hash).toBe("#/east");

    await show(<Win key="words" title="Words"><Field /></Win>, width);
    await type(".f", "Never wake me");
    openAlert("#/~messages/m_1");
    await settled(60);
    expect(windows()).toEqual(["Words"]);
    expect(document.querySelector<HTMLInputElement>(".f")!.value).toBe("Never wake me");
    history.back();
    await settled(60);
    expect([location.hash, windows().join()]).toEqual(["#/east", "Words"]);
  });
}
