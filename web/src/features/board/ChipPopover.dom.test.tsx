import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/demo", width: 390, height: 844 });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IdeasChip } = await import("../ideas/IdeasChip");
const { BigChangeChip } = await import("./BigChangeChip");
const { layersOf } = await import("../../app/backEntry");

test.each(["ideas", "big-change"])("Back closes %s before leaving the board on phone", async (name) => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  history.replaceState(null, "", "#/previous");
  history.pushState(null, "", "#/demo");
  try {
    const ticket = {
      id: "sample", status: "backlog" as const,
      ideas: [{ id: "idea", at: new Date().toISOString(), title: "Sample", why: "Example" }],
      bigChange: { lines: 500, files: 2, limit: 400 },
    };
    await act(async () => root.render(name === "ideas"
      ? <IdeasChip slug="demo" ticket={ticket} />
      : <BigChangeChip slug="demo" ticket={ticket} />));
    const trigger = document.querySelector<HTMLButtonElement>(`.badge.${name}`)!;
    await act(async () => trigger.click());
    expect(document.activeElement?.matches(".menu-sheet .primary")).toBe(true);
    expect(layersOf(history.state)).toHaveLength(1);
    await act(async () => history.back());
    expect(location.hash).toBe("#/demo");
    expect(document.querySelector(".menu-sheet")).toBeNull();
    expect(document.activeElement === trigger).toBe(true);
    await act(async () => history.back());
    expect(location.hash).toBe("#/previous");
  } finally {
    act(() => root.unmount());
  }
});

test("a sheet survives keyboard resize, a popover closes on resize, both close across 720px", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const resize = async (width: number) => act(async () => {
    window.happyDOM.setWindowSize({ width, height: 500 });
    window.dispatchEvent(new Event("resize"));
  });
  try {
    await act(async () => root.render(<BigChangeChip slug="demo" ticket={{
      id: "sample", status: "backlog", bigChange: { lines: 500, files: 2, limit: 400 },
    }} />));
    const trigger = document.querySelector<HTMLButtonElement>(".badge.big-change")!;
    const open = () => act(async () => trigger.click());
    await open();
    await resize(390);
    expect(document.querySelector(".menu-sheet")).toBeTruthy();
    await resize(920);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await open();
    await resize(900);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await open();
    await resize(390);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  } finally {
    act(() => root.unmount());
  }
});
