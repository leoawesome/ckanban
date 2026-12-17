import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TicketWorkDetails } = await import("./TicketWorkDetails");

for (const branch of [null, "ck/another-name"]) {
  test(`Copy ID without opening work details (${branch ?? "no branch"})`, async () => {
    const id = "t_20261217_abcd";
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      act(() => root.render(createElement(TicketWorkDetails, { id, branch })));
      expect(host.querySelector("code")?.textContent).toBe(id);
      expect(host.querySelector("details")?.open).toBe(branch ? false : undefined);
      const button = host.querySelector("button")!;
      expect(button.closest("details")).toBeNull();
      expect(button.textContent).toBe("Copy ID");
      await act(async () => button.click());
      expect(await navigator.clipboard.readText()).toBe(id);
      expect(button.textContent).toBe("Copied");
      if (branch) expect(host.querySelector("details code")?.textContent).toBe(branch);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
}

test("Copy ID reports a blocked clipboard", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const write = navigator.clipboard.writeText;
  try {
    navigator.clipboard.writeText = async () => { throw new Error("Denied"); };
    act(() => root.render(createElement(TicketWorkDetails, { id: "t_20261217_abcd" })));
    const button = host.querySelector("button")!;
    await act(async () => button.click());
    expect(button.textContent).toBe("Copy failed");
  } finally {
    navigator.clipboard.writeText = write;
    act(() => root.unmount());
  }
});
