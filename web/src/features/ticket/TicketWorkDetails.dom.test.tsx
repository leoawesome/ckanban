import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TicketWorkDetails } = await import("./TicketWorkDetails");

test("Work details only shows the branch and copies its full name", async () => {
  const branch = "ck/another-name";
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    act(() => root.render(createElement(TicketWorkDetails, { branch })));
    expect(host.querySelector("details")?.open).toBe(false);
    expect(host.querySelector("details code")?.textContent).toBe(branch);
    const button = host.querySelector("button")!;
    expect(button.textContent).toBe("Copy name");
    await act(async () => button.click());
    expect(await navigator.clipboard.readText()).toBe(branch);
    expect(button.textContent).toBe("Copied");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test("Copy name reports a blocked clipboard", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const write = navigator.clipboard.writeText;
  try {
    navigator.clipboard.writeText = async () => { throw new Error("Denied"); };
    act(() => root.render(createElement(TicketWorkDetails, { branch: "ck/another-name" })));
    const button = host.querySelector("button")!;
    await act(async () => button.click());
    expect(button.textContent).toBe("Copy failed");
  } finally {
    navigator.clipboard.writeText = write;
    act(() => root.unmount());
  }
});
