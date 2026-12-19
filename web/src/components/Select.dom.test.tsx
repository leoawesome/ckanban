import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/demo", width: 390, height: 844 });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Select } = await import("./Select");
const { layersOf } = await import("../app/backEntry");

async function back() {
  await act(async () => {
    history.replaceState({ ckLayers: layersOf(history.state).slice(0, -1) }, "");
    window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  });
}

test.each([390, 844])("phone Back dismisses only the picker opened at %ipx and restores focus", async (width) => {
  const { Modal } = await import("./Modal");
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const url = location.href;
  let closed = false;
  try {
    await act(async () => { window.happyDOM.setViewport({ width, height: 844 }); });
    await act(async () => root.render(<Modal title="New ticket" onClose={() => { closed = true; }}>
      <Select ariaLabel="Model" value="a" options={[{ value: "a", label: "Model A" }, { value: "b", label: "Model B" }]}
        onChange={() => { throw new Error("unexpected selection"); }} />
    </Modal>));
    const trigger = document.querySelector<HTMLButtonElement>('[aria-label="Model"]')!;
    await act(async () => trigger.click());
    await act(async () => { window.happyDOM.setViewport({ width: 390, height: 844 }); });
    expect(document.querySelector(".menu-sheet")).toBeTruthy();
    expect(layersOf(history.state)).toHaveLength(2);
    await back();
    expect(closed).toBe(false);
    expect(document.querySelector(".menu-sheet")).toBeNull();
    expect(document.activeElement === trigger).toBe(true);
    expect(trigger.textContent).toBe("Model A");
    expect(location.href).toBe(url);
    await back();
    expect(closed).toBe(true);
  } finally {
    act(() => root.unmount());
  }
});
