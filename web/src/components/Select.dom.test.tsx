import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/demo", width: 390, height: 844 });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Select } = await import("./Select");
const { layersOf, openBackEntry } = await import("../app/backEntry");

test("phone Back dismisses only the picker and returns focus to its trigger", async () => {
  let asked = false;
  const close = openBackEntry(() => { asked = true; });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    await act(async () => root.render(<Select value="a" options={[{ value: "a", label: "Model A" }]}
      onChange={() => { throw new Error("unexpected selection"); }} />));
    const form = history.state;
    const trigger = document.querySelector("button")!;
    await act(async () => trigger.click());
    expect(document.querySelector(".menu-sheet")).toBeTruthy();
    expect(layersOf(history.state)).toHaveLength(2);
    await act(async () => {
      history.replaceState(form, "");
      window.dispatchEvent(new PopStateEvent("popstate", { state: form }));
    });
    expect(asked).toBe(false);
    expect(document.querySelector(".menu-sheet")).toBeNull();
    expect(document.activeElement === trigger).toBe(true);
    expect(trigger.textContent).toBe("Model A");
  } finally {
    act(() => root.unmount());
    close();
  }
});
