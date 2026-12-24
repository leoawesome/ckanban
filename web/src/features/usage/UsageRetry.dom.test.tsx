// The Usage tab when loading failed: it says so and offers Retry.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} } });
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../../lib/api");
const { UsagePanel, useTicketUsage } = await import("./UsagePanel");

test("usage that didn't load offers Retry, and a retry that works shows the runs", async () => {
  let down = true;
  api.ticketUsage = (async () => {
    if (down) throw new Error("The board isn't answering.");
    return { runs: [{ kind: "work", startedAt: "2026-12-24T10:00:00.000Z", plans: {}, tokens: 0, costUsd: 0 }], totals: { costUsd: 0, tokens: 0 } };
  }) as never;
  const Tab = () => {
    const { usage, error, reload } = useTicketUsage("red", "one");
    return createElement(UsagePanel, { usage, error, onRetry: reload });
  };
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(Tab)));
  const box = document.querySelector('[role="alert"]')!;
  expect(box.textContent).toContain("Couldn't load the usage: The board isn't answering.");
  const retry = box.querySelector("button")!;
  expect(retry.textContent).toBe("Retry");
  down = false;
  await act(async () => retry.click());
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(document.querySelectorAll(".usage-table tbody tr")).toHaveLength(1);
  await act(async () => root.unmount());
});
