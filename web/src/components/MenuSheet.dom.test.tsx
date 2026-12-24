// The phone's Back with a menu sheet open (happy-dom, its real history): it closes the menu and nothing else.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/demo", width: 390, height: 844 });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());

const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TaskMenu } = await import("../features/family/TaskMenu");
const { TicketMenu } = await import("../features/ticket/TicketMenu");
const { Modal } = await import("./Modal");
const { layersOf } = await import("../app/backEntry");

let root: ReturnType<typeof createRoot>;
const later = () => act(() => new Promise<void>((r) => setTimeout(r, 20)));
afterEach(async () => { await act(async () => root.unmount()); await later(); });
const back = async () => { await act(async () => history.back()); await later(); };
const more = () => document.querySelector<HTMLButtonElement>(".row-more-btn")!;
const sheet = () => !!document.querySelector(".menu-sheet");
const windows = () => [...document.querySelectorAll("[role=dialog][aria-modal]")].map((w) => (w.textContent!.includes("Sure?") ? "Sure?" : "Under"));
const layers = () => layersOf(history.state).length;

/** A window with a task's ⋯ in it; "Make it its own work" opens a second window. */
function Page() {
  const [open, setOpen] = useState(true);
  const [ask, setAsk] = useState(false);
  return <>
    {open && <Modal title="Under" onClose={() => setOpen(false)}>
      <TaskMenu title="Bread" shown={false} showHint="" busy={false} onShow={() => {}} ownWork={{ hint: "", run: () => setAsk(true) }} />
    </Modal>}
    {ask && <Modal title="Sure?" onClose={() => setAsk(false)}>Own work</Modal>}
  </>;
}
async function start(width = 390) {
  await act(async () => { window.happyDOM.setViewport({ width, height: 844 }); });
  history.replaceState(null, "", "#/before");
  history.pushState(null, "", "#/demo");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Page />));
  await act(async () => more().click());
}

test("Back closes a ⋯ menu only, the next Back what is under it", async () => {
  await start();
  expect([sheet(), windows()]).toEqual([true, ["Under"]]);
  await back();
  expect([sheet(), windows()]).toEqual([false, ["Under"]]);
  expect(document.activeElement === more()).toBe(true);
  await back();
  expect(windows()).toEqual([]);
  expect(location.hash).toBe("#/demo");
  await back();
  expect(location.hash).toBe("#/before");
});

test("a menu closed by a tap outside leaves no Back step behind", async () => {
  await start();
  const dim = document.querySelector(".menu-sheet")!;
  await act(async () => {
    dim.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    dim.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await later();
  expect([sheet(), layers()]).toEqual([false, 1]);
  await back();
  expect(windows()).toEqual([]);
});

test("a window opened from the menu: Back closes just that window", async () => {
  await start();
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".menu-sheet .menu-item")].at(-1)!.click());
  await later();
  expect([sheet(), windows(), layers()]).toEqual([false, ["Under", "Sure?"], 2]);
  await back();
  expect(windows()).toEqual(["Under"]);
  await back();
  expect(windows()).toEqual([]);
  expect(location.hash).toBe("#/demo");
});

test("a pick that also closes the window under the menu leaves no Back step behind", async () => {
  function Details() {
    const [sheet, setSheet] = useState(true);
    const [ask, setAsk] = useState(false);
    return <>
      {sheet && <Modal title="Under" onClose={() => setSheet(false)}>
        <TicketMenu ticket={{ id: "t_1", status: "review" } as never} working={false} onPick={() => setSheet(false)} canBranch={false} onBranch={() => {}} onCheckPr={() => {}} onDelete={() => setAsk(true)} />
      </Modal>}
      {ask && <Modal title="Sure?" onClose={() => setAsk(false)}>Delete</Modal>}
    </>;
  }
  await act(async () => { window.happyDOM.setViewport({ width: 390, height: 844 }); });
  history.replaceState(null, "", "#/before");
  history.pushState(null, "", "#/demo");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<Details />));
  await act(async () => document.querySelector<HTMLButtonElement>(".more-btn")!.click());
  await later();
  await act(async () => document.querySelector<HTMLButtonElement>(".menu-sheet .danger")!.click());
  await later();
  expect([windows(), layers()]).toEqual([["Sure?"], 1]);
  await back();
  expect(windows()).toEqual([]);
  await back();
  expect(location.hash).toBe("#/before");
});

test("on a computer a menu adds no Back step", async () => {
  await start(1280);
  const own = layers();
  expect(document.querySelector(".row-more-menu")).not.toBeNull();
  await act(async () => more().click());
  await later();
  expect(layers()).toBe(own);
});
